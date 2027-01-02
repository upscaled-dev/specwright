import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { spawn } from "node:child_process";
import {
  runBoundedCommand,
  TERMINATION_GRACE_MS,
  WINDOWS_TERMINATION_BUDGET_MS,
  WINDOWS_TERMINATION_WORST_CASE_MS,
  type BoundedCommandResult,
} from "../../core/bounded-command-runner";
import {
  readProcessIdentity,
  readProcessTable,
  type ProcessEntry,
} from "../../core/windows-process-tree";
import {
  ExecutionAdmission,
  ExecutionAdmissionBlockedError,
  type AdmissionRecord,
  type AdmissionStore,
} from "../../core/execution-admission";
import { Logger } from "../../utils/logger";
import { shellQuote } from "../../utils/shell";
import { readPosixProcesses } from "../../core/posix-process-tree";
import * as cooperativeStop from "../../core/playwright-cli-cancellation";

vi.mock("node:child_process", () => ({ spawn: vi.fn(), execFile: vi.fn() }));
vi.mock("../../core/posix-process-tree", async (importOriginal) => ({
  ...await importOriginal<typeof import("../../core/posix-process-tree")>(), readPosixProcesses: vi.fn(),
}));
// The transports are stubbed; the survivor resolver they feed stays real.
vi.mock("../../core/windows-process-tree", async (importOriginal) => ({
  ...await importOriginal<typeof import("../../core/windows-process-tree")>(),
  readProcessIdentity: vi.fn(),
  readProcessTable: vi.fn(),
}));

const ROOT = { pid: 4242, creationDate: 1_000 };
const TABLE_TIMEOUT = "PowerShell timed out after 5000ms";
const RUNNING_TREE: readonly ProcessEntry[] = [
  { pid: 4242, parentPid: 1, creationDate: 1_000 },
  { pid: 4343, parentPid: 4242, creationDate: 2_000 },
];

/** Serializes like the durable store, so a dropped undefined field shows up in the read-back. */
class JsonStore implements AdmissionStore {
  private readonly records = new Map<string, string>();

  public readAll(): Promise<readonly AdmissionRecord[]> {
    return Promise.resolve([...this.records].map(([id, value]) => ({
      id,
      value: JSON.parse(value) as unknown,
    })));
  }

  public write(record: AdmissionRecord): Promise<void> {
    this.records.set(record.id, JSON.stringify(record.value));
    return Promise.resolve();
  }

  public remove(id: string): Promise<void> {
    this.records.delete(id);
    return Promise.resolve();
  }
}

class FakeChild extends EventEmitter {
  public readonly pid = 4242;
  public readonly exitCode = null;
  public readonly signalCode = null;
  public readonly stdout = new PassThrough();
  public readonly stderr = new PassThrough();
  public readonly kill = vi.fn(() => true);
}

// The POSIX grace, then the one poll that lets an exited child be reaped before the final look.
const POSIX_POLL_MS = 25;
const POSIX_ESCALATION_MS = TERMINATION_GRACE_MS + POSIX_POLL_MS;

describe("runBoundedCommand cancellation", () => {
  const logger = Logger.create();
  let groupAlive: boolean;

  beforeEach(() => {
    vi.useFakeTimers();
    groupAlive = true;
    vi.mocked(readProcessIdentity).mockResolvedValue(undefined);
    vi.mocked(readProcessTable).mockRejectedValue(new Error(TABLE_TIMEOUT));
    vi.mocked(readPosixProcesses).mockResolvedValue([{
      ...ROOT, parentPid: process.pid, groupId: ROOT.pid, running: true,
    }]);
    vi.spyOn(logger, "warn").mockImplementation(() => {});
    vi.spyOn(logger, "error").mockImplementation(() => {});
    vi.spyOn(process, "kill").mockImplementation((_pid, signal) => {
      if (signal === 0 && !groupAlive) {
        const error = new Error("gone") as NodeJS.ErrnoException;
        error.code = "ESRCH";
        throw error;
      }
      return true;
    });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  function warnings(): string {
    return vi.mocked(logger.warn).mock.calls.map(([message]) => message).join("\n");
  }

  async function expectBlocked(
    result: Promise<BoundedCommandResult>,
    reason: string,
    kind: "unconfirmed-stop" | "windows-tree"
  ): Promise<void> {
    const stopped = await result;
    expect(stopped).toMatchObject({
      success: false,
      returnCode: 1,
      terminationFailure: expect.stringContaining(reason),
      terminationLease: { kind, failure: stopped.terminationFailure },
    });
    expect(stopped.error).toBe(stopped.terminationFailure);
    expect(logger.error).toHaveBeenCalledExactlyOnceWith(stopped.terminationFailure, expect.any(Object));
  }

  function signals(): unknown[][] {
    return vi.mocked(process.kill).mock.calls.filter(([, signal]) => signal !== 0);
  }

  /** Drive the settle window the Windows sequence waits out between kill and probe. */
  async function settleTermination(cycles = 1): Promise<void> {
    await vi.advanceTimersByTimeAsync(cycles * (TERMINATION_GRACE_MS + 1));
  }

  /** The identity and table steps run before the kill, so let them finish first. */
  async function awaitKiller(run: { killers: FakeChild[] }, index = 0): Promise<FakeChild> {
    for (let tick = 0; tick < 50 && run.killers.length <= index; tick += 1) {
      await vi.advanceTimersByTimeAsync(0);
    }
    const killer = run.killers[index];
    if (killer === undefined) {throw new Error("taskkill was never spawned");}
    return killer;
  }

  function cancelledRun(options: {
    killer?: FakeChild; taskkillExit?: number; workingDir?: string; command?: string; freezeOnCancel?: boolean;
  } = {}) {
    const child = new FakeChild();
    const killers: FakeChild[] = [];
    vi.mocked(spawn).mockImplementation((command) => {
      if (command !== "taskkill") {return child as never;}
      const killer = options.killer ?? new FakeChild();
      killers.push(killer);
      const exit = options.taskkillExit;
      if (exit !== undefined) {queueMicrotask(() => killer.emit("close", exit));}
      return killer as never;
    });
    const controller = new AbortController();
    let settled = false;
    const result = runBoundedCommand({
      command: options.command ?? shellQuote(process.execPath),
      workingDir: options.workingDir ?? "/ws",
      logger,
      signal: controller.signal,
      freezeOnCancel: options.freezeOnCancel ?? false,
    });
    void result.then(() => {settled = true;});
    controller.abort();
    return {
      child,
      killers,
      result: result as Promise<BoundedCommandResult>,
      settled: () => settled,
    };
  }

  it.each(["ESRCH", "EPERM"])("keeps POSIX cancellation bounded when signaling returns %s", async (code) => {
    vi.spyOn(process, "platform", "get").mockReturnValue("darwin");
    vi.mocked(process.kill).mockImplementation((_pid, signal) => {
      if (signal !== 0 || !groupAlive) {
        const error = new Error(code) as NodeJS.ErrnoException;
        error.code = signal === 0 ? "ESRCH" : code;
        throw error;
      }
      return true;
    });
    const run = cancelledRun();
    await vi.advanceTimersByTimeAsync(0);
    groupAlive = false;
    await settleTermination();
    await expect(run.result).resolves.toMatchObject({ error: "Cancelled", returnCode: 130 });
    if (code === "EPERM") {expect(warnings()).toContain("Failed to signal process group with SIGTERM: EPERM");}
    else {expect(warnings()).not.toContain("Failed to signal process group");}
  });

  it("releases immediately when the POSIX process group is already gone", async () => {
    vi.spyOn(process, "platform", "get").mockReturnValue("darwin");
    groupAlive = false;
    const run = cancelledRun();
    await expect(run.result).resolves.toMatchObject({ error: "Cancelled", returnCode: 130 });
    expect(signals()).toEqual([]);
  });

  it("blocks when the POSIX inventory cannot confirm ownership and only uses the owned handle", async () => {
    vi.spyOn(process, "platform", "get").mockReturnValue("darwin");
    vi.mocked(readPosixProcesses).mockRejectedValue(new Error("process inventory unavailable"));
    const run = cancelledRun();
    await expectBlocked(run.result, "process inventory unavailable", "unconfirmed-stop");
    expect(run.child.kill).toHaveBeenCalledWith("SIGKILL");
    expect(signals()).toEqual([]);
  });

  it("never signals a reused POSIX pid from an earlier detached member", async () => {
    vi.spyOn(process, "platform", "get").mockReturnValue("darwin");
    const ownRoot = { ...ROOT, parentPid: process.pid, groupId: ROOT.pid, running: true };
    const detached = { pid: 4343, parentPid: ROOT.pid, groupId: 4343, creationDate: 2_000, running: true };
    vi.mocked(readPosixProcesses).mockResolvedValueOnce([ownRoot, detached]).mockResolvedValue([
      { ...detached, parentPid: 1, creationDate: 3_000 },
    ]);
    const run = cancelledRun();
    groupAlive = false;
    await expect(run.result).resolves.toMatchObject({ error: "Cancelled", returnCode: 130 });
    expect(signals()).toEqual([]);
  });

  it("gives a surviving POSIX group the full grace after each signal before leasing it", async () => {
    vi.spyOn(process, "platform", "get").mockReturnValue("darwin");
    const run = cancelledRun();
    await vi.advanceTimersByTimeAsync(POSIX_ESCALATION_MS - 1);
    expect(signals()).toEqual([[-4242, "SIGTERM"]]);
    await vi.advanceTimersByTimeAsync(1);
    expect(signals()).toEqual([[-4242, "SIGTERM"], [-4242, "SIGKILL"]]);
    await vi.advanceTimersByTimeAsync(POSIX_ESCALATION_MS - 1);
    expect(run.settled()).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await expect(run.result).resolves.toMatchObject({
      returnCode: 1, terminationLease: { kind: "posix-group", pgid: 4242 },
    });
  });

  it("freezes a debug group before the census and stops it directly after verifying ownership", async () => {
    vi.spyOn(process, "platform", "get").mockReturnValue("darwin");
    vi.mocked(readPosixProcesses).mockClear();
    const run = cancelledRun({ freezeOnCancel: true });
    expect(signals()).toEqual([[-4242, "SIGSTOP"]]);
    await vi.advanceTimersByTimeAsync(0);
    expect(signals()).toEqual([[-4242, "SIGSTOP"], [-4242, "SIGKILL"]]);
    expect(run.settled()).toBe(false);

    groupAlive = false;
    await vi.advanceTimersToNextTimerAsync();
    await expect(run.result).resolves.toMatchObject({ error: "Cancelled", returnCode: 130 });
    expect(readPosixProcesses).toHaveBeenCalledTimes(2);
    expect((await run.result).terminationLease).toBeUndefined();
  });

  /** Runs `afterProbe` following each liveness probe, with a way to stall the monotonic clock. */
  function onEachProbe(afterProbe: (stall: (ms: number) => void) => void): void {
    vi.spyOn(process, "platform", "get").mockReturnValue("darwin");
    const now = performance.now.bind(performance);
    let stalled = 0;
    vi.spyOn(performance, "now").mockImplementation(() => now() + stalled);
    const kill = vi.mocked(process.kill).getMockImplementation();
    vi.mocked(process.kill).mockImplementation((pid, signal) => {
      const alive = kill?.(pid, signal) ?? true;
      if (signal === 0) {afterProbe((ms) => {stalled += ms;});}
      return alive;
    });
  }

  const ancestorPid = 1_000_000_001;
  it.each([
    ["darwin", ancestorPid, 130],
    ["darwin", 1, 1],
    ["linux", ancestorPid, 1],
  ] as const)("classifies a delayed %s Stop with a new group under parent %i", async (platform, parentPid, returnCode) => {
    let probes = 0;
    onEachProbe(stall => {
      probes += 1;
      if (probes === 2) {
        // The first grace poll ran before Node could reap the exited child.
        stall(TERMINATION_GRACE_MS);
      }
    });
    vi.spyOn(process, "platform", "get").mockReturnValue(platform);
    const root = { ...ROOT, parentPid: process.pid, groupId: ROOT.pid, running: true, ownerUid: 501 };
    const host = { ...root, pid: process.pid, parentPid: ancestorPid, groupId: ancestorPid };
    const ancestor = { ...root, pid: ancestorPid, parentPid: 1, groupId: ancestorPid };
    const newGroup = { ...root, pid: 4343, parentPid, groupId: 4343, creationDate: ROOT.creationDate + 1000 };
    vi.mocked(readPosixProcesses).mockResolvedValueOnce([root, host, ancestor]).mockResolvedValue([host, ancestor, newGroup]);

    const run = cancelledRun();
    await vi.advanceTimersByTimeAsync(POSIX_POLL_MS);
    expect(signals()).toEqual([[-4242, "SIGTERM"]]);
    expect(run.settled()).toBe(false);
    groupAlive = false;
    run.child.emit("exit", null);
    await vi.advanceTimersByTimeAsync(POSIX_POLL_MS);

    if (returnCode === 130) {
      const result = await run.result;
      expect(result).toMatchObject({ error: "Cancelled", returnCode: 130 });
      expect(result.terminationLease).toBeUndefined();
    } else {
      await expectBlocked(run.result, "a process detached during Stop", "unconfirmed-stop");
    }
    expect(signals()).toEqual([[-4242, "SIGTERM"]]);
  });

  it("holds the POSIX grace to elapsed time when the event loop runs late", async () => {
    // Every 25ms poll costs 125ms, so a grace counted in polls would run for ten seconds.
    onEachProbe((stall) => stall(100));
    const run = cancelledRun();
    await vi.advanceTimersByTimeAsync(TERMINATION_GRACE_MS / 5);
    expect(signals()).toEqual([[-4242, "SIGTERM"]]);
    await vi.advanceTimersByTimeAsync(50);
    expect(signals()).toEqual([[-4242, "SIGTERM"], [-4242, "SIGKILL"]]);
    await vi.advanceTimersByTimeAsync(POSIX_ESCALATION_MS);
    await run.result;
  });

  it.each([["forward", 3_600_000], ["back", -3_600_000]])("keeps the POSIX grace when the wall clock steps %s", async (_direction, step) => {
    let probes = 0;
    onEachProbe(() => {
      probes += 1;
      if (probes === 2) {vi.setSystemTime(Date.now() + step);}
    });
    const run = cancelledRun();
    await vi.advanceTimersByTimeAsync(POSIX_ESCALATION_MS - 1);
    expect(signals()).toEqual([[-4242, "SIGTERM"]]);
    await vi.advanceTimersByTimeAsync(1);
    expect(signals()).toEqual([[-4242, "SIGTERM"], [-4242, "SIGKILL"]]);
    await vi.advanceTimersByTimeAsync(POSIX_ESCALATION_MS);
    await run.result;
  });

  it("reports a taskkill spawn failure without stranding cancellation", async () => {
    vi.spyOn(process, "platform", "get").mockReturnValue("win32");
    vi.mocked(readProcessIdentity).mockResolvedValue(ROOT);
    vi.mocked(readProcessTable).mockResolvedValueOnce(RUNNING_TREE);
    const run = cancelledRun();
    vi.mocked(spawn).mockImplementation(() => {throw new Error("taskkill unavailable");});
    await settleTermination();
    await expectBlocked(run.result, "Process-tree termination failed to start: taskkill unavailable.", "windows-tree");
  });

  it("keeps a taskkill error authoritative when a later close also fires", async () => {
    vi.spyOn(process, "platform", "get").mockReturnValue("win32");
    vi.mocked(readProcessIdentity).mockResolvedValue(ROOT);
    vi.mocked(readProcessTable).mockResolvedValueOnce(RUNNING_TREE);
    const killer = new FakeChild();
    const run = cancelledRun({ killer });
    await awaitKiller(run);
    killer.stderr.write("access denied");
    killer.emit("error", new Error("permission denied"));
    killer.emit("close", 0);
    await settleTermination();
    await expectBlocked(run.result, "Process-tree termination failed: permission denied. access denied", "windows-tree");
  });

  it("reports a signal-terminated taskkill without inventing an exit code", async () => {
    vi.spyOn(process, "platform", "get").mockReturnValue("win32");
    vi.mocked(readProcessIdentity).mockResolvedValue(ROOT);
    vi.mocked(readProcessTable).mockResolvedValueOnce(RUNNING_TREE);
    const killer = new FakeChild();
    const run = cancelledRun({ killer });
    await awaitKiller(run);
    killer.emit("close", null);
    await settleTermination();
    await expectBlocked(run.result, "taskkill exit code unknown", "windows-tree");
  });

  it("starts no further inventory when a delayed identity and taskkill consume the confirmation budget", async () => {
    vi.spyOn(process, "platform", "get").mockReturnValue("win32");
    vi.mocked(readProcessIdentity).mockImplementation(() => new Promise(resolve => {
      setTimeout(() => resolve(ROOT), WINDOWS_TERMINATION_BUDGET_MS - 1_000);
    }));
    vi.mocked(readProcessTable).mockResolvedValue(RUNNING_TREE);
    const run = cancelledRun();
    await vi.advanceTimersByTimeAsync(WINDOWS_TERMINATION_WORST_CASE_MS);
    await expectBlocked(run.result, "confirmation window elapsed", "windows-tree");
    expect(run.killers).toHaveLength(1);
    expect(readProcessTable).toHaveBeenCalledOnce();
  });

  it.each(["retry inventory", "second confirmation"] as const)("releases Windows cancellation when survivors vanish at the %s", async (boundary) => {
    vi.spyOn(process, "platform", "get").mockReturnValue("win32");
    vi.mocked(readProcessIdentity).mockResolvedValue(ROOT);
    const gone = [{ pid: 900, parentPid: 1, creationDate: 1 }];
    vi.mocked(readProcessTable).mockResolvedValueOnce(RUNNING_TREE).mockResolvedValueOnce(RUNNING_TREE);
    if (boundary === "second confirmation") {vi.mocked(readProcessTable).mockResolvedValueOnce(RUNNING_TREE);}
    vi.mocked(readProcessTable).mockResolvedValue(gone);
    const run = cancelledRun({ taskkillExit: 0 });
    await settleTermination(2);
    await expect(run.result).resolves.toMatchObject({ error: "Cancelled", returnCode: 130 });
    expect(run.killers).toHaveLength(boundary === "retry inventory" ? 1 : 2);
  });

  it.runIf(process.platform !== "win32")(
    "waits through SIGKILL and a gone-group probe after the direct child exits",
    async () => {
      const run = cancelledRun();

      run.child.emit("exit", 130);
      await vi.advanceTimersByTimeAsync(POSIX_ESCALATION_MS);

      expect(signals()).toEqual([[-4242, "SIGTERM"], [-4242, "SIGKILL"]]);
      expect(run.settled()).toBe(false);

      groupAlive = false;
      await vi.advanceTimersByTimeAsync(TERMINATION_GRACE_MS + 1);

      await expect(run.result).resolves.toMatchObject({ error: "Cancelled", returnCode: 130 });
    }
  );

  // Releasing the run while the tree is still dying lets the next one start against a process that
  // still holds the report file, the browser and the port.
  it.runIf(process.platform !== "win32")(
    "holds the run open until the TERM probe confirms the group is gone",
    async () => {
      const run = cancelledRun();

      await vi.advanceTimersByTimeAsync(0);
      groupAlive = false;
      await vi.advanceTimersByTimeAsync(TERMINATION_GRACE_MS + 1);

      expect(signals()).toEqual([[-4242, "SIGTERM"]]);
      await expect(run.result).resolves.toMatchObject({ error: "Cancelled", returnCode: 130 });
    }
  );

  it.runIf(process.platform !== "win32")(
    "surfaces an admission-unsafe termination failure after both bounded probes fail",
    async () => {
      const run = cancelledRun();

      await vi.advanceTimersByTimeAsync(2 * POSIX_ESCALATION_MS);

      await expect(run.result).resolves.toMatchObject({
        success: false,
        returnCode: 1,
        terminationFailure: expect.stringContaining("could not be confirmed"),
      });
    }
  );

  it.runIf(process.platform !== "win32")(
    "does not treat a direct-child error as tree-exit evidence",
    async () => {
      const run = cancelledRun();

      run.child.emit("error", new Error("kill EPERM"));
      expect(run.settled()).toBe(false);
      groupAlive = false;
      await vi.advanceTimersByTimeAsync(TERMINATION_GRACE_MS + 1);

      await expect(run.result).resolves.toMatchObject({ error: "Cancelled", returnCode: 130 });
    }
  );

  it("awaits successful identity-verified taskkill completion on Windows", async () => {
    vi.spyOn(process, "platform", "get").mockReturnValue("win32");
    vi.mocked(readProcessIdentity).mockResolvedValue(ROOT);
    vi.mocked(readProcessTable).mockResolvedValueOnce(RUNNING_TREE)
      .mockResolvedValue([{ pid: 900, parentPid: 1, creationDate: 1 }]);
    const killer = new FakeChild();
    const run = cancelledRun({ killer });
    await awaitKiller(run);

    expect(run.settled()).toBe(false);
    expect(vi.mocked(spawn)).toHaveBeenCalledWith(
      "taskkill",
      ["/pid", "4242", "/T", "/F"],
      expect.anything()
    );
    killer.emit("close", 0);
    await settleTermination();

    await expect(run.result).resolves.toMatchObject({ error: "Cancelled", returnCode: 130 });
  });

  it.each(["gone", "child remains", "unreadable", "root remains"] as const)(
    "verifies the Windows inventory after the cooperative CLI close when %s", async (after) => {
      vi.spyOn(process, "platform", "get").mockReturnValue("win32");
      vi.mocked(readProcessIdentity).mockResolvedValue(ROOT);
      const rows = vi.mocked(readProcessTable).mockResolvedValueOnce(RUNNING_TREE);
      const unrelated = [{ pid: ROOT.pid, parentPid: 99, creationDate: 9_000 }];
      if (after === "unreadable") {rows.mockRejectedValueOnce(new Error(TABLE_TIMEOUT));}
      else if (after === "child remains") {rows.mockResolvedValueOnce([...unrelated, RUNNING_TREE[1]!]);}
      else if (after === "root remains") {rows.mockResolvedValueOnce(RUNNING_TREE).mockResolvedValueOnce(unrelated);}
      else {rows.mockResolvedValueOnce(unrelated);}

      vi.spyOn(cooperativeStop, "playwrightCliInvocation").mockReturnValue({ executable: "node", args: [] });
      const stop = vi.spyOn(cooperativeStop, "stopPlaywrightCli").mockResolvedValue(true);
      const workingDir = fs.mkdtempSync(path.join(os.tmpdir(), "cooperative-stop-"));
      try {
        const modules = path.join(workingDir, "node_modules");
        fs.mkdirSync(path.join(modules, ".bin"), { recursive: true });
        fs.writeFileSync(path.join(modules, "playwright.js"), "");
        fs.writeFileSync(path.join(modules, ".bin", "playwright.cmd"), '"%~dp0\\..\\playwright.js" %*\r\n');
        const run = cancelledRun({ command: "npx playwright test", workingDir, taskkillExit: 0 });
        if (after === "root remains") {await settleTermination();}
        if (after === "gone" || after === "root remains") {
          await expect(run.result).resolves.toMatchObject({ error: "Cancelled" });
        } else {
          await expectBlocked(run.result, after === "unreadable" ? TABLE_TIMEOUT : "left 1 process running: 4343", "windows-tree");
        }
        expect(rows.mock.invocationCallOrder[0]!).toBeLessThan(stop.mock.invocationCallOrder[0]!);
        expect(rows.mock.invocationCallOrder[1]!).toBeGreaterThan(stop.mock.invocationCallOrder[0]!);
        expect(run.killers).toHaveLength(after === "root remains" ? 1 : 0);
      } finally {fs.rmSync(workingDir, { recursive: true, force: true });}
    }
  );

  it.each([
    ["nonzero", (killer: FakeChild) => killer.emit("close", 5), "exit code 5"],
    ["error", (killer: FakeChild) => killer.emit("error", new Error("spawn EPERM")), "spawn EPERM"],
  ])("retains taskkill's %s diagnostic on an identity-verified attempt", async (_kind, fail, message) => {
    vi.spyOn(process, "platform", "get").mockReturnValue("win32");
    vi.mocked(readProcessIdentity).mockResolvedValue(ROOT);
    vi.mocked(readProcessTable).mockResolvedValueOnce(RUNNING_TREE)
      .mockRejectedValue(new Error(TABLE_TIMEOUT));
    const killer = new FakeChild();
    const run = cancelledRun({ killer });
    await awaitKiller(run);

    fail(killer);
    await settleTermination();
    await expectBlocked(run.result, TABLE_TIMEOUT, "windows-tree");
    expect((await run.result).terminationFailure).toContain(message);
    expect(readProcessTable).toHaveBeenCalledTimes(2);
  });

  it("keeps a block with the reason the spawn-time identity could not be captured", async () => {
    vi.spyOn(process, "platform", "get").mockReturnValue("win32");
    vi.mocked(readProcessIdentity).mockRejectedValue(new Error("PowerShell exited with code 1: Access denied"));

    const run = cancelledRun({ taskkillExit: 0 });

    await expectBlocked(
      run.result,
      "the process identity is unknown (PowerShell exited with code 1: Access denied)",
      "unconfirmed-stop"
    );
    expect(run.child.kill).toHaveBeenCalledWith("SIGKILL");
    expect(run.killers).toHaveLength(0);
  });

  it.each([
    [{ pid: 4242, parentPid: 1, creationDate: 9_000 }],
    [{ pid: 4242, parentPid: 1, creationDate: undefined }],
    [{ pid: 900, parentPid: 1, creationDate: 1 }],
  ])("never targets a numeric root that lacks an exact fresh identity match: %s", async (...rows) => {
    vi.spyOn(process, "platform", "get").mockReturnValue("win32");
    vi.mocked(readProcessIdentity).mockResolvedValue(ROOT);
    vi.mocked(readProcessTable).mockResolvedValue(rows);
    const run = cancelledRun();
    await expectBlocked(run.result, "no longer has its captured identity", "unconfirmed-stop");
    expect(run.killers).toHaveLength(0);
    expect(run.child.kill).toHaveBeenCalledWith("SIGKILL");
  });

  it.each([false, true])("does not re-kill a gone or reused root while its recorded child survives (reused: %s)", async (reused) => {
    vi.spyOn(process, "platform", "get").mockReturnValue("win32");
    vi.mocked(readProcessIdentity).mockResolvedValue(ROOT);
    const child = { pid: 4343, parentPid: 4242, creationDate: 2_000 };
    vi.mocked(readProcessTable).mockResolvedValueOnce(RUNNING_TREE)
      .mockResolvedValue([child, ...(reused ? [{ pid: 4242, parentPid: 1, creationDate: 9_000 }] : [])]);
    const run = cancelledRun({ taskkillExit: 0 });
    await settleTermination();
    await expect(run.result).resolves.toMatchObject({
      terminationLease: { survivors: [{ pid: 4343, creationDate: 2_000 }] },
    });
    expect(run.killers).toHaveLength(1);
  });

  it("checks the root again immediately before a retry when its pid was reused after the first confirmation", async () => {
    vi.spyOn(process, "platform", "get").mockReturnValue("win32");
    vi.mocked(readProcessIdentity).mockResolvedValue(ROOT);
    vi.mocked(readProcessTable).mockResolvedValueOnce(RUNNING_TREE)
      .mockResolvedValueOnce(RUNNING_TREE)
      .mockResolvedValue([{ pid: 4242, parentPid: 1, creationDate: 9_000 },
        { pid: 4343, parentPid: 4242, creationDate: 2_000 }]);
    const run = cancelledRun({ taskkillExit: 0 });
    await settleTermination();
    await expect(run.result).resolves.toMatchObject({
      terminationLease: { survivors: [{ pid: 4343, creationDate: 2_000 }] },
    });
    expect(run.killers).toHaveLength(1);
  });

  it("retains confirmed survivors when a retry inventory becomes unreadable", async () => {
    vi.spyOn(process, "platform", "get").mockReturnValue("win32");
    vi.mocked(readProcessIdentity).mockResolvedValue(ROOT);
    vi.mocked(readProcessTable).mockResolvedValueOnce(RUNNING_TREE).mockResolvedValueOnce(RUNNING_TREE)
      .mockRejectedValue(new Error(TABLE_TIMEOUT));
    const run = cancelledRun({ taskkillExit: 0 });
    await settleTermination();
    await expect(run.result).resolves.toMatchObject({
      terminationFailure: expect.stringContaining(TABLE_TIMEOUT),
      terminationLease: { survivors: [ROOT, { pid: 4343, creationDate: 2_000 }] },
    });
    expect(run.killers).toHaveLength(1);
  });

  it("retains newly observed descendants when the final confirmation becomes unreadable", async () => {
    vi.spyOn(process, "platform", "get").mockReturnValue("win32");
    vi.mocked(readProcessIdentity).mockResolvedValue(ROOT);
    vi.mocked(readProcessTable).mockResolvedValueOnce(RUNNING_TREE).mockResolvedValueOnce(RUNNING_TREE)
      .mockResolvedValueOnce([...RUNNING_TREE, { pid: 4444, parentPid: 4343, creationDate: 3_000 }])
      .mockRejectedValue(new Error(TABLE_TIMEOUT));
    const run = cancelledRun({ taskkillExit: 0 });
    await settleTermination(2);
    await expect(run.result).resolves.toMatchObject({
      terminationLease: { survivors: [ROOT, { pid: 4343, creationDate: 2_000 },
        { pid: 4444, creationDate: 3_000 }] },
    });
    expect(run.killers).toHaveLength(2);
  });

  it("rewalks the final Windows probe from a vanished pinned parent without blaming a later PID reuse", async () => {
    vi.spyOn(process, "platform", "get").mockReturnValue("win32");
    vi.mocked(readProcessIdentity).mockResolvedValue(ROOT);
    vi.mocked(readProcessTable).mockResolvedValueOnce(RUNNING_TREE).mockResolvedValueOnce(RUNNING_TREE)
      .mockResolvedValueOnce(RUNNING_TREE)
      .mockResolvedValue([
        { pid: 4444, parentPid: 4343, creationDate: 3_000 },
        { pid: 4445, parentPid: 4343, creationDate: Date.now() + 100_000 },
      ]);
    const run = cancelledRun({ taskkillExit: 0 });
    await settleTermination(2);
    await expect(run.result).resolves.toMatchObject({
      terminationLease: { survivors: [{ pid: 4444, creationDate: 3_000 }] },
    });
  });

  it.each([false, true])("handles a late child when the missing root PID is reused: %s", async (reused) => {
    vi.spyOn(process, "platform", "get").mockReturnValue("win32");
    vi.mocked(readProcessIdentity).mockResolvedValue(ROOT);
    const lateChild = { pid: 4422, parentPid: ROOT.pid, creationDate: Date.now() + 1 };
    vi.mocked(readProcessTable).mockResolvedValueOnce([RUNNING_TREE[0]!]).mockResolvedValue([
      lateChild, ...(reused ? [{ pid: ROOT.pid, parentPid: 1, creationDate: Date.now() + 1 }] : []),
    ]);
    const run = cancelledRun({ taskkillExit: 0 });
    await settleTermination();
    if (reused) {await expect(run.result).resolves.toMatchObject({ error: "Cancelled", returnCode: 130 });}
    else {
      await expectBlocked(run.result, "its ownership could not be verified", "unconfirmed-stop");
      expect((await run.result).terminationFailure).not.toContain(String(lateChild.pid));
    }
    expect(run.killers).toHaveLength(1);
  });

  it("retains descendants enrolled by the first confirmation when the fresh retry probe fails", async () => {
    vi.spyOn(process, "platform", "get").mockReturnValue("win32");
    vi.mocked(readProcessIdentity).mockResolvedValue(ROOT);
    vi.mocked(readProcessTable).mockResolvedValueOnce(RUNNING_TREE)
      .mockResolvedValueOnce([...RUNNING_TREE, { pid: 4444, parentPid: 4343, creationDate: 3_000 }])
      .mockRejectedValue(new Error(TABLE_TIMEOUT));
    const run = cancelledRun({ taskkillExit: 0 });
    await settleTermination();
    await expect(run.result).resolves.toMatchObject({
      terminationFailure: expect.stringContaining("3 recorded processes"),
      terminationLease: { survivors: [ROOT, { pid: 4343, creationDate: 2_000 },
        { pid: 4444, creationDate: 3_000 }] },
    });
    expect(run.killers).toHaveLength(1);
  });

  it("releases a Windows run once every recorded identity is gone", async () => {
    vi.spyOn(process, "platform", "get").mockReturnValue("win32");
    vi.mocked(readProcessIdentity).mockResolvedValue(ROOT);
    vi.mocked(readProcessTable)
      .mockResolvedValueOnce(RUNNING_TREE)
      .mockResolvedValue([{ pid: 900, parentPid: 1, creationDate: 1 }]);

    // taskkill reports 128 ("process not found") because the tree already died on its own.
    const run = cancelledRun({ taskkillExit: 128 });
    await settleTermination();

    await expect(run.result).resolves.toMatchObject({ error: "Cancelled", returnCode: 130 });
    await expect(run.result).resolves.not.toHaveProperty("terminationLease");
    expect(run.killers).toHaveLength(1);
  });

  it("allows a fresh execution after slow Windows inventory and taskkill confirm cancellation", async () => {
    vi.spyOn(process, "platform", "get").mockReturnValue("win32");
    vi.mocked(readProcessIdentity).mockResolvedValue(ROOT);
    let probes = 0;
    vi.mocked(readProcessTable).mockImplementation(() => new Promise((resolve) => {
      const rows = probes++ === 0 ? RUNNING_TREE : [{ pid: 900, parentPid: 1, creationDate: 1 }];
      setTimeout(() => resolve(rows), 3_000);
    }));
    const killer = new FakeChild();
    const run = cancelledRun({ killer });
    await vi.advanceTimersByTimeAsync(3_000);
    await awaitKiller(run);
    setTimeout(() => killer.emit("close", 0), 3_000);

    await vi.advanceTimersByTimeAsync(6_000);
    expect(run.settled()).toBe(false);
    await vi.advanceTimersByTimeAsync(2_000);
    const cancelled = await run.result;
    expect(cancelled).toMatchObject({ error: "Cancelled", returnCode: 130 });
    expect(cancelled).not.toHaveProperty("terminationFailure");
    expect(cancelled).not.toHaveProperty("terminationLease");
    expect(killer.kill).not.toHaveBeenCalled();

    const freshChild = new FakeChild();
    vi.mocked(spawn).mockReturnValue(freshChild as never);
    const fresh = runBoundedCommand({ command: shellQuote(process.execPath), workingDir: "/ws", logger });
    freshChild.stdout.write("fresh execution completed\n");
    freshChild.emit("close", 0);
    await expect(fresh).resolves.toMatchObject({ success: true, output: "fresh execution completed\n" });
  });

  it("retries the kill and leases the identities it could not prove gone", async () => {
    vi.spyOn(process, "platform", "get").mockReturnValue("win32");
    vi.mocked(readProcessIdentity).mockResolvedValue(ROOT);
    vi.mocked(readProcessTable).mockResolvedValue(RUNNING_TREE);

    const run = cancelledRun({ taskkillExit: 0 });
    await settleTermination(2);

    await expect(run.result).resolves.toMatchObject({
      success: false,
      terminationFailure: expect.stringContaining("left 2 processes running: 4242, 4343"),
      terminationLease: {
        kind: "windows-tree",
        pid: 4242,
        root: ROOT,
        survivors: [ROOT, { pid: 4343, creationDate: 2_000 }],
        failure: expect.any(String),
      },
    });
    expect(run.killers).toHaveLength(2);
  });

  it("returns every member of a large confirmed surviving tree", async () => {
    vi.spyOn(process, "platform", "get").mockReturnValue("win32");
    vi.mocked(readProcessIdentity).mockResolvedValue(ROOT);
    vi.mocked(readProcessTable).mockResolvedValue([
      { pid: 4242, parentPid: 1, creationDate: 1_000 },
      ...Array.from({ length: 250 }, (_unused, index) => ({
        pid: 5_000 + index,
        parentPid: 4242,
        creationDate: 2_000,
      })),
    ]);

    const run = cancelledRun({ taskkillExit: 0 });
    await settleTermination(2);
    const result = await run.result;

    expect(result.terminationFailure).toContain("left 251 processes running");
    expect(result.terminationFailure).toContain("and 231 more");
    const survivors = result.terminationLease?.kind === "windows-tree" ? result.terminationLease.survivors : [];
    expect(survivors).toHaveLength(251);
    expect(survivors[0]).toEqual(ROOT);
  });

  it("blocks with the reader's reason when the table fails before the kill", async () => {
    vi.spyOn(process, "platform", "get").mockReturnValue("win32");
    vi.mocked(readProcessIdentity).mockResolvedValue(ROOT);

    const run = cancelledRun({ taskkillExit: 0 });

    await expectBlocked(run.result, `the Windows process table could not be read (${TABLE_TIMEOUT})`, "unconfirmed-stop");
    expect(run.killers).toHaveLength(0);
    expect(run.child.kill).toHaveBeenCalledWith("SIGKILL");
  });

  it("rechecks the enumerated members when the first confirming table cannot be read", async () => {
    vi.spyOn(process, "platform", "get").mockReturnValue("win32");
    vi.mocked(readProcessIdentity).mockResolvedValue(ROOT);
    vi.mocked(readProcessTable).mockResolvedValueOnce(RUNNING_TREE)
      .mockRejectedValue(new Error("PowerShell exited with code 1: Access denied"));

    const run = cancelledRun({ taskkillExit: 0 });
    await settleTermination();
    await expectBlocked(run.result, "could not be read (PowerShell exited with code 1: Access denied)", "windows-tree");
    const result = await run.result;
    expect(result.terminationFailure).toContain("2 recorded processes remain unproven: 4242, 4343");
    expect(result.terminationFailure).not.toContain("left 2 processes running");
    expect(run.killers).toHaveLength(1);

    const store = new JsonStore();
    const host = () => new ExecutionAdmission(store, { bootId: () => undefined });
    await host().block(result.terminationLease!);
    vi.mocked(readProcessTable).mockResolvedValue(RUNNING_TREE);
    const reopened = host();
    await expect(reopened.ensureAvailable()).rejects.toMatchObject({
      recovery: expect.stringContaining("End the leftover processes in Task Manager"),
    });
    vi.mocked(readProcessTable).mockResolvedValue([{ pid: ROOT.pid, parentPid: 1, creationDate: 9_000 }]);
    await expect(reopened.ensureAvailable()).resolves.toBeUndefined();
    expect(run.killers).toHaveLength(1);
  });

  it("blocks when the first confirming table fails and a member lacks a stable identity", async () => {
    vi.spyOn(process, "platform", "get").mockReturnValue("win32");
    vi.mocked(readProcessIdentity).mockResolvedValue(ROOT);
    vi.mocked(readProcessTable).mockResolvedValueOnce([
      RUNNING_TREE[0]!, { pid: 4343, parentPid: ROOT.pid, creationDate: undefined },
    ]).mockRejectedValue(new Error(TABLE_TIMEOUT));
    const run = cancelledRun({ taskkillExit: 0 });

    await settleTermination();
    await expectBlocked(run.result, TABLE_TIMEOUT, "windows-tree");
    expect(run.killers).toHaveLength(1);
    const store = new JsonStore();
    const host = () => new ExecutionAdmission(store, { bootId: () => undefined });
    await host().block((await run.result).terminationLease!);
    await expect(host().ensureAvailable()).rejects.toMatchObject({
      lease: { kind: "unconfirmed-stop" },
      recovery: expect.stringContaining("Restart the computer"),
    });
  });

  it("blocks on any bookkeeping failure with the thrown reason", async () => {
    vi.spyOn(process, "platform", "get").mockReturnValue("win32");
    vi.mocked(readProcessIdentity).mockResolvedValue(ROOT);
    vi.mocked(readProcessTable).mockResolvedValue(null as never);

    const run = cancelledRun({ taskkillExit: 0 });

    await expectBlocked(run.result, "Process termination could not be confirmed:", "unconfirmed-stop");
  });

  it("treats an empty process-table answer as a failed probe", async () => {
    vi.spyOn(process, "platform", "get").mockReturnValue("win32");
    vi.mocked(readProcessIdentity).mockResolvedValue(ROOT);
    const actual = await vi.importActual<typeof import("../../core/windows-process-tree")>(
      "../../core/windows-process-tree"
    );
    vi.mocked(readProcessTable).mockImplementation(
      () => actual.readProcessTable(() => Promise.resolve(""))
    );

    const run = cancelledRun({ taskkillExit: 0 });

    await expectBlocked(run.result, "could not be read (PowerShell returned no process rows)", "unconfirmed-stop");
  });

  it("blocks with the deadline text when the confirmation window elapses", async () => {
    vi.spyOn(process, "platform", "get").mockReturnValue("win32");
    vi.mocked(readProcessIdentity).mockResolvedValue(ROOT);
    vi.mocked(readProcessTable)
      .mockResolvedValueOnce(RUNNING_TREE)
      .mockReturnValue(new Promise(() => { /* the probe never answers */ }));

    const run = cancelledRun({ taskkillExit: 0 });
    await vi.advanceTimersByTimeAsync(WINDOWS_TERMINATION_BUDGET_MS + 1);
    await expectBlocked(run.result, "confirmation window elapsed", "windows-tree");
  });

  it.each([
    [
      "never answers",
      () => new Promise<undefined>(() => { /* pending */ }),
      "the identity query did not answer within the confirmation window",
    ],
    [
      "finds the process already gone",
      () => Promise.resolve(undefined),
      "the process exited or had no readable creation time when its identity was queried",
    ],
  ])("uses only the owned handle when the identity query %s", async (_case, identity, reason) => {
    vi.spyOn(process, "platform", "get").mockReturnValue("win32");
    vi.mocked(readProcessIdentity).mockImplementation(identity);

    const run = cancelledRun({ taskkillExit: 5 });
    await vi.advanceTimersByTimeAsync(WINDOWS_TERMINATION_BUDGET_MS + 1);
    await expectBlocked(run.result, `the process identity is unknown (${reason})`, "unconfirmed-stop");

    expect(run.killers).toHaveLength(0);
    expect(run.child.kill).toHaveBeenCalledWith("SIGKILL");
    expect(readProcessTable).not.toHaveBeenCalled();
  });

  it("names the cause a probe hit even when the kill outlasts the window", async () => {
    vi.spyOn(process, "platform", "get").mockReturnValue("win32");
    vi.mocked(readProcessIdentity).mockImplementation(() => new Promise((resolve) => {
      setTimeout(() => resolve(ROOT), WINDOWS_TERMINATION_BUDGET_MS - 1_000);
    }));

    const run = cancelledRun();
    // The table answers "unreadable" with time to spare; the kill that follows runs past the window.
    await vi.advanceTimersByTimeAsync(WINDOWS_TERMINATION_WORST_CASE_MS);
    await expectBlocked(run.result, "process table could not be read", "unconfirmed-stop");
    expect((await run.result).terminationFailure).not.toContain("confirmation window elapsed");
  });

  it("hands admission a lease that clears once the identities are gone", async () => {
    vi.spyOn(process, "platform", "get").mockReturnValue("win32");
    vi.mocked(readProcessIdentity).mockResolvedValue(ROOT);
    vi.mocked(readProcessTable).mockResolvedValue(RUNNING_TREE);
    const run = cancelledRun({ taskkillExit: 0 });
    await settleTermination(2);
    const lease = (await run.result).terminationLease;
    if (lease === undefined) {throw new Error("the surviving tree produced no lease");}

    let table: readonly ProcessEntry[] = RUNNING_TREE;
    const admission = new ExecutionAdmission(undefined, {
      processTable: () => Promise.resolve(table),
    });
    await admission.block(lease);

    await expect(admission.ensureAvailable()).rejects.toMatchObject({
      recovery: expect.stringContaining("End the leftover processes in Task Manager"),
    });

    table = [{ pid: 4242, parentPid: 1, creationDate: 9_999 }];
    await expect(admission.ensureAvailable()).resolves.toBeUndefined();
    expect(admission.blocked).toBe(false);
  });

  it("keeps a pid-only member blocking after the lease is persisted and read back", async () => {
    vi.spyOn(process, "platform", "get").mockReturnValue("win32");
    vi.mocked(readProcessIdentity).mockResolvedValue(ROOT);
    // Windows reports no creation instant for 4343, so the lease can only record its pid.
    vi.mocked(readProcessTable).mockResolvedValue([
      { pid: 4242, parentPid: 1, creationDate: 1_000 },
      { pid: 4343, parentPid: 4242, creationDate: undefined },
    ]);
    const run = cancelledRun({ taskkillExit: 0 });
    await settleTermination(2);
    const lease = (await run.result).terminationLease;
    if (lease === undefined) {throw new Error("the surviving tree produced no lease");}

    const store = new JsonStore();
    const bootId = () => "win32:4182";
    await new ExecutionAdmission(store, { bootId }).block(lease);

    let table: readonly ProcessEntry[] = [{ pid: 4343, parentPid: 1, creationDate: 9_999 }];
    const reopened = new ExecutionAdmission(store, {
      bootId,
      processTable: () => Promise.resolve(table),
    });

    await expect(reopened.ensureAvailable())
      .rejects.toBeInstanceOf(ExecutionAdmissionBlockedError);

    table = [{ pid: 900, parentPid: 1, creationDate: 5 }];
    await expect(reopened.ensureAvailable()).resolves.toBeUndefined();
  });

  it("captures no Windows identity for a run that cannot be cancelled", async () => {
    vi.spyOn(process, "platform", "get").mockReturnValue("win32");
    const child = new FakeChild();
    vi.mocked(spawn).mockReturnValue(child as never);
    const pending = runBoundedCommand({
      command: shellQuote(process.execPath),
      workingDir: "/ws",
      logger,
    });

    child.emit("close", 0);

    await expect(pending).resolves.toMatchObject({ success: true });
    expect(readProcessIdentity).not.toHaveBeenCalled();
  });

  it("retains POSIX diagnostics delivered between exit and close", async () => {
    vi.spyOn(process, "platform", "get").mockReturnValue("linux");
    groupAlive = false;
    const child = new FakeChild();
    const onOutput = vi.fn();
    vi.mocked(spawn).mockReturnValue(child as never);
    const pending = runBoundedCommand({ command: "missing-command", workingDir: "/ws", logger, shell: true, onOutput });

    child.emit("exit", 127);
    await vi.advanceTimersByTimeAsync(0);
    child.stderr.write("missing-command: not found\n");
    child.emit("close", 127);

    await expect(pending).resolves.toMatchObject({ returnCode: 127, error: "missing-command: not found\n" });
    expect(onOutput).toHaveBeenCalledExactlyOnceWith("stderr", "missing-command: not found\n");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("begins POSIX group cleanup at exit and releases the pipe wait on Stop", async () => {
    vi.spyOn(process, "platform", "get").mockReturnValue("linux");
    const child = new FakeChild();
    const controller = new AbortController();
    vi.mocked(spawn).mockReturnValue(child as never);
    const pending = runBoundedCommand({ command: shellQuote(process.execPath), workingDir: "/ws", logger, signal: controller.signal });

    child.emit("exit", 0);
    expect(signals()).toEqual([[-4242, "SIGTERM"]]);
    controller.abort();
    groupAlive = false;
    await vi.advanceTimersByTimeAsync(POSIX_POLL_MS);

    await expect(pending).resolves.toMatchObject({ returnCode: 130, error: "Cancelled" });
    expect(child.stdout.destroyed).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("keeps a spawn error outside cancellation on its own failure result", async () => {
    const child = new FakeChild();
    vi.mocked(spawn).mockReturnValue(child as never);
    const pending = runBoundedCommand({ command: shellQuote(process.execPath), workingDir: "/ws", logger });

    child.emit("error", new Error("spawn ENOENT"));

    await expect(pending).resolves.toMatchObject({
      success: false,
      error: "spawn ENOENT",
      returnCode: 1,
    });
  });
});
