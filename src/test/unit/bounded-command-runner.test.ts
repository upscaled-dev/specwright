import { describe, expect, it, vi } from "vitest";
import * as path from "node:path";
import * as fs from "node:fs";
import * as os from "node:os";
import {
  BoundedCommandOutput,
  parseExecutableCommand,
  resolveExecutableCommand,
  runBoundedCommand,
  TERMINATION_GRACE_MS,
  WINDOWS_TERMINATION_WORST_CASE_MS,
} from "../../core/bounded-command-runner";
import { EXECUTION_LIMITS } from "../../core/execution-limits";
import { Logger } from "../../utils/logger";
import { shellQuote } from "../../utils/shell";
import { scopeDarwinProcessInventory } from "./helpers/darwin-fixture-inventory";

const logger = Logger.create();

function nodeCommand(script: string): string {
  return `${shellQuote(process.execPath)} -e ${shellQuote(script)}`;
}

describe("runBoundedCommand", () => {
  it("parses argv without a shell and prevents implicit npx installs", () => {
    expect(parseExecutableCommand('npx playwright test --grep "login works"')).toEqual({
      executable: "npx",
      args: ["--no-install", "playwright", "test", "--grep", "login works"],
    });
    expect(parseExecutableCommand('"C:\\Program Files\\node.exe" "C:\\work\\a.js"')).toEqual({
      executable: "C:\\Program Files\\node.exe",
      args: ["C:\\work\\a.js"],
    });
    expect(() => parseExecutableCommand("npm test && curl example.test")).toThrow("Shell operator");
  });

  it("resolves Windows bddgen and Playwright shims through Node without a shell", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "specwright-win-bin-"));
    const bin = path.join(root, "node_modules", ".bin");
    fs.mkdirSync(bin, { recursive: true });
    try {
      const bddgen = path.join(root, "node_modules", "playwright-bdd", "dist", "cli", "index.js");
      const playwright = path.join(root, "node_modules", "@playwright", "test", "cli.js");
      fs.mkdirSync(path.dirname(bddgen), { recursive: true });
      fs.mkdirSync(path.dirname(playwright), { recursive: true });
      fs.writeFileSync(bddgen, "");
      fs.writeFileSync(playwright, "");
      fs.writeFileSync(
        path.join(bin, "bddgen.cmd"),
        "@SETLOCAL\r\n" +
        "@IF NOT DEFINED NODE_PATH (\r\n" +
        '  @SET "NODE_PATH=C:\\pnpm\\node_modules"\r\n' +
        ") ELSE (\r\n" +
        '  @SET "NODE_PATH=C:\\pnpm\\node_modules;%NODE_PATH%"\r\n' +
        ")\r\n" +
        '@IF EXIST "%~dp0\\node.exe" (\r\n' +
        '  "%~dp0\\node.exe" "%~dp0\\..\\playwright-bdd\\dist\\cli\\index.js" %*\r\n' +
        ") ELSE (\r\n" +
        '  node "%~dp0\\..\\playwright-bdd\\dist\\cli\\index.js" %*\r\n' +
        ")\r\n"
      );
      fs.writeFileSync(
        path.join(bin, "playwright.cmd"),
        '@ECHO off\r\nnode "%dp0%\\..\\@playwright\\test\\cli.js" %*\r\n'
      );
      expect(resolveExecutableCommand(
        'pnpm exec bddgen --config "bdd config.ts"',
        root,
        "win32"
      )).toEqual({
        executable: "node",
        args: [bddgen, "--config", "bdd config.ts"],
      });
      expect(resolveExecutableCommand("npx playwright test", root, "win32")).toEqual({
        executable: "node",
        args: [playwright, "test"],
      });
      expect(() => resolveExecutableCommand("npx missing test", root, "win32"))
        .toThrow("not installed");
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("executes POSIX bddgen and Playwright bins directly through their Node shebangs", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "specwright-posix-bin-"));
    const bin = path.join(root, "node_modules", ".bin");
    fs.mkdirSync(bin, { recursive: true });
    try {
      const bddgen = path.join(root, "node_modules", "playwright-bdd", "cli.js");
      const playwright = path.join(root, "node_modules", "playwright", "cli.js");
      for (const [name, target] of [["bddgen", bddgen], ["playwright", playwright]] as const) {
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(target, "#!/usr/bin/env node\n", { mode: 0o755 });
        fs.symlinkSync(path.relative(bin, target), path.join(bin, name));
      }

      expect(resolveExecutableCommand("npx bddgen", root, "linux")).toEqual({
        executable: fs.realpathSync(bddgen),
        args: [],
      });
      expect(resolveExecutableCommand("npx playwright test", root, "linux")).toEqual({
        executable: fs.realpathSync(playwright),
        args: ["test"],
      });
      for (const [command, executable, args] of [
        ['npm exec -- bddgen --config "bdd config.ts"', bddgen, ["--config", "bdd config.ts"]],
        ['pnpm exec bddgen --config "bdd config.ts"', bddgen, ["--config", "bdd config.ts"]],
        ['yarn bddgen --config "bdd config.ts"', bddgen, ["--config", "bdd config.ts"]],
        ['yarn run bddgen --config "bdd config.ts"', bddgen, ["--config", "bdd config.ts"]],
        ['npm exec -- playwright test --grep "login works"', playwright, ["test", "--grep", "login works"]],
        ['pnpm exec playwright test --grep "login works"', playwright, ["test", "--grep", "login works"]],
        ['yarn playwright test --grep "login works"', playwright, ["test", "--grep", "login works"]],
        ['yarn run playwright test --grep "login works"', playwright, ["test", "--grep", "login works"]],
      ] as const) {
        expect(resolveExecutableCommand(command, root, "linux")).toEqual({
          executable: fs.realpathSync(executable),
          args,
        });
      }
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("never falls back to package-manager execution when a local bin is missing", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "specwright-missing-bin-"));
    try {
      for (const command of [
        "npx missing test",
        "npm exec -- missing test",
        "pnpm exec missing test",
        "yarn missing test",
        "yarn run missing test",
      ]) {
        expect(() => resolveExecutableCommand(command, root, "linux")).toThrow("not installed");
      }
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
  it("streams all chunks while retaining bounded diagnostic tails", async () => {
    const bytes = EXECUTION_LIMITS.outputTailBytesPerStream + 4096;
    const streamed = { stdout: "", stderr: "" };
    const result = await runBoundedCommand({
      command: nodeCommand(
        `process.stdout.write("o".repeat(${bytes}));process.stderr.write("e".repeat(${bytes}));`
      ),
      workingDir: process.cwd(),
      logger,
      onOutput: (stream, text) => {streamed[stream] += text;},
    });

    expect(result.success).toBe(true);
    expect(result.outputStreamed).toBe(true);
    expect(streamed.stdout).toContain("o".repeat(4096));
    expect(streamed.stderr).toContain("e".repeat(4096));
    expect(streamed.stdout).toContain(
      `retained ${EXECUTION_LIMITS.outputTailBytesPerStream} bytes, discarded 4096 bytes`
    );
    expect(streamed.stderr).toContain(
      `retained ${EXECUTION_LIMITS.outputTailBytesPerStream} bytes, discarded 4096 bytes`
    );
    expect(result.output).toContain(
      `retained ${EXECUTION_LIMITS.outputTailBytesPerStream} bytes, discarded 4096 bytes`
    );
    expect(result.error).toContain(
      `retained ${EXECUTION_LIMITS.outputTailBytesPerStream} bytes, discarded 4096 bytes`
    );
    expect(Buffer.byteLength(result.output)).toBeLessThan(bytes);
    expect(Buffer.byteLength(result.error)).toBeLessThan(bytes);
    // A real spawn writing half a megabyte pays node's start-up and, on Windows, the exit grace
    // that drains inherited handles; the 5s default leaves a slow runner no room.
  }, 20_000);

  // The flood must outlast every termination path, so a Stop starved by the writes settles at the
  // child's own end and fails the budget below instead of hanging to the suite timeout.
  const FLOOD_LIFETIME_MS = 30_000;
  // Head-room over the ladder's worst case for a cold or loaded runner, kept far below
  // FLOOD_LIFETIME_MS so a starved cancellation still fails the budget rather than the child's end.
  const SLOW_RUNNER_MARGIN_MS = 10_000;
  const CANCEL_SETTLE_BUDGET_MS = WINDOWS_TERMINATION_WORST_CASE_MS + SLOW_RUNNER_MARGIN_MS;
  // The child announces its pid on its first write so the kill can be checked against the process
  // itself. The exit timer is armed by the first flood write rather than at boot, so the margin
  // between a starved cancellation and CANCEL_SETTLE_BUDGET_MS does not shrink with a cold start.
  const FLOODING_CHILD =
    'process.stdout.write(process.pid + "\\n");' +
    "let armed = false;" +
    "setInterval(() => {" +
    ' process.stdout.write("x".repeat(65536));' +
    " if (armed) { return; }" +
    " armed = true;" +
    ` setTimeout(() => process.exit(0), ${FLOOD_LIFETIME_MS});` +
    "}, 0);";

  const stillRunning = (pid: number): boolean => {
    try {
      process.kill(pid, 0);
      return true;
    } catch (error) {
      return (error as NodeJS.ErrnoException).code !== "ESRCH";
    }
  };

  it("keeps cancellation responsive while output is heavy", async () => {
    const controller = new AbortController();
    let chunkArrived: () => void = () => undefined;
    const flooding = new Promise<void>((resolve) => {chunkArrived = resolve;});
    let childPid = 0;
    let announced = "";
    const pending = runBoundedCommand({
      command: nodeCommand(FLOODING_CHILD),
      workingDir: process.cwd(),
      logger,
      signal: controller.signal,
      onOutput: (_stream, text) => {
        // Stop accumulating once the pid line is complete; the flood that follows is unbounded.
        if (childPid > 0) {
          chunkArrived();
          return;
        }
        announced += text;
        const end = announced.indexOf("\n");
        if (end < 0) {return;}
        childPid = Number(announced.slice(0, end));
        if (announced.length > end + 1) {chunkArrived();}
      },
    });

    // Cancel only once the writes are provably under way, so Stop really does race the flood. A
    // child that died before its first chunk settles `pending` instead, which keeps that failure on
    // the result assertions rather than hanging until the suite timeout.
    await Promise.race([flooding, pending]);
    const abortedAt = Date.now();
    controller.abort();
    const result = await pending;
    const settleMs = Date.now() - abortedAt;

    expect(result.success).toBe(false);
    // A Windows ladder that cannot confirm the kill inside its budget fails closed by design, and a
    // slow runner reaches that legitimately. Either verdict is accepted, neither half-applied.
    if (process.platform === "win32" && result.error !== "Cancelled") {
      expect(result.error).toMatch(/^Process-tree termination /);
      expect(result.terminationFailure).toBe(result.error);
      expect(result.terminationLease).toBeDefined();
      expect(result.returnCode).toBe(1);
    } else {
      // This child is shell-less and childless, so taskkill's verdict on the root covers the whole
      // tree and "Cancelled" does mean it is gone. Do not copy that reading into a shell-spawned
      // test: terminateWindowsTree also returns undefined when no identity could be read and
      // taskkill merely exited 0, having probed nothing.
      expect(result.error).toBe("Cancelled");
      expect(result.terminationFailure).toBeUndefined();
      expect(result.terminationLease).toBeUndefined();
      expect(result.returnCode).toBe(130);
    }
    expect(settleMs).toBeLessThan(CANCEL_SETTLE_BUDGET_MS);
    expect(Buffer.byteLength(result.output)).toBeLessThanOrEqual(
      EXECUTION_LIMITS.outputTailBytesPerStream + 120
    );
    // Unconditional under either verdict: only the bookkeeping may be inconclusive, the flood child
    // still has to be gone. The fail-closed branch carries no kill evidence of its own.
    expect(childPid).toBeGreaterThan(0);
    await vi.waitFor(() => expect(stillRunning(childPid)).toBe(false), { timeout: 5_000, interval: 50 });
  }, 45_000);

  it("gives a shell hook that reads stdin an immediate end of input", async () => {
    const result = await runBoundedCommand({
      command: nodeCommand("process.stdin.resume().on('end',()=>process.stdout.write('end of input'))"),
      workingDir: process.cwd(),
      logger,
      shell: true,
      signal: AbortSignal.timeout(10_000),
    });

    expect(result).toMatchObject({ success: true, output: "end of input" });
  }, 20_000);

  it.skipIf(process.platform === "win32")("settles a Stop when the process group exits, not at the end of the grace", async () => {
    const controller = new AbortController();
    let abortedAt = 0;
    const result = await runBoundedCommand({
      command: nodeCommand(
        "process.on('SIGTERM',()=>process.stdout.write('stopped',()=>process.exit(0)));" +
        `setTimeout(()=>{},${FLOOD_LIFETIME_MS});process.stdout.write('ready ');`
      ),
      workingDir: process.cwd(),
      logger,
      signal: controller.signal,
      onOutput: () => {
        if (abortedAt > 0) {return;}
        abortedAt = Date.now();
        controller.abort();
      },
    });

    expect(Date.now() - abortedAt).toBeLessThan(TERMINATION_GRACE_MS);
    expect(result).toMatchObject({ error: "Cancelled", returnCode: 130, output: "ready stopped" });
  }, 20_000);

  it.runIf(process.platform === "linux" || process.platform === "darwin")("stops a descendant in a detached process group before reporting cancellation", async () => {
    const controller = new AbortController();
    let detachedPid = 0;
    const result = await runBoundedCommand({
      command: nodeCommand(
        "const helper = require('node:child_process').spawn(process.execPath, ['-e', 'setTimeout(() => {}, 5000)'], " +
        "{ detached: true, stdio: 'ignore' }); helper.unref(); console.log(helper.pid); setTimeout(() => {}, 6000);"
      ),
      workingDir: process.cwd(),
      logger,
      signal: controller.signal,
      onOutput: (_stream, text) => {
        detachedPid = Number(text.trim());
        controller.abort();
      },
    });

    expect(detachedPid).toBeGreaterThan(0);
    expect(result).toMatchObject({ error: "Cancelled", returnCode: 130 });
    const procStat = process.platform === "linux" && fs.existsSync(`/proc/${detachedPid}/stat`)
      ? fs.readFileSync(`/proc/${detachedPid}/stat`, "utf8") : "";
    const running = procStat ? procStat[procStat.lastIndexOf(")") + 2] !== "Z" : stillRunning(detachedPid);
    expect(running).toBe(false);
  }, 20_000);

  it.runIf(process.platform === "linux" || process.platform === "darwin")("blocks cancellation when TERM cleanup leaves a new unverified orphan", async () => {
    const controller = new AbortController();
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "late-detached-"));
    const marker = path.join(directory, "helper.pid");
    try {
      const result = await runBoundedCommand({
        command: nodeCommand([
          "process.once('SIGTERM', () => {",
          "  const helper = require('node:child_process').spawn(process.execPath, ['-e', 'setTimeout(() => {}, 5000)'],",
          "    { detached: true, stdio: 'ignore' });",
          `  require('node:fs').writeFileSync(${JSON.stringify(marker)}, String(helper.pid));`,
          "  helper.unref(); process.exit(0);",
          "}); setTimeout(() => {}, 6000); console.log('ready');",
        ].join("\n")),
        workingDir: process.cwd(),
        logger,
        signal: controller.signal,
        onOutput: () => controller.abort(),
      });

      const helper = Number(fs.readFileSync(marker, "utf8"));
      expect(stillRunning(helper)).toBe(true);
      expect(result).toMatchObject({ returnCode: 1, terminationLease: { kind: "unconfirmed-stop" } });
      expect(result.terminationFailure).toContain("its ownership could not be verified");
      expect(result.terminationFailure).not.toContain(String(helper));
    } finally {fs.rmSync(directory, { recursive: true, force: true });}
  }, 20_000);

  it.runIf(process.platform === "linux" || process.platform === "darwin").each(["during Stop", "before Stop"] as const)(
    "blocks cancellation when an orphan outlives a detached group leader started %s", async (started) => {
    const controller = new AbortController();
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "late-detached-worker-"));
    const marker = path.join(directory, "worker.json");
    const launchWorker = [
      "const worker = require('node:child_process').spawn(process.execPath, ['-e', 'setTimeout(() => {}, 5000)'], { stdio: 'ignore' });",
      `require('node:fs').writeFileSync(${JSON.stringify(marker)}, JSON.stringify({ worker: worker.pid, leader: process.pid }));`,
      "worker.unref(); process.exit(0);",
    ].join("\n");
    const launchBeforeStop = started === "before Stop";
    const launcher = launchBeforeStop
      ? `process.once('SIGTERM', () => { ${launchWorker} }); setTimeout(() => {}, 6000); console.log('ready');`
      : launchWorker;
    const spawnLauncher = `const launcher = require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(launcher)}],
      { detached: true, stdio: ['ignore', 'pipe', 'ignore'] }); launcher.once('exit', () => process.exit(0));`;
    try {
      const result = await runBoundedCommand({
        command: nodeCommand(launchBeforeStop ? [
          spawnLauncher,
          "process.once('SIGTERM', () => launcher.kill('SIGTERM'));",
          "launcher.stdout.once('data', () => console.log('ready'));",
        ].join("\n") : `process.once('SIGTERM', () => { ${spawnLauncher} }); setTimeout(() => {}, 6000); console.log('ready');`),
        workingDir: process.cwd(),
        logger,
        signal: controller.signal,
        onOutput: () => controller.abort(),
      });

      const { worker, leader } = JSON.parse(fs.readFileSync(marker, "utf8")) as { worker: number; leader: number };
      expect(stillRunning(leader)).toBe(false);
      expect(stillRunning(worker)).toBe(true);
      expect(result).toMatchObject({ returnCode: 1, terminationLease: { kind: "unconfirmed-stop" } });
      expect(result.terminationFailure).toContain("its ownership could not be verified");
      expect(result.terminationFailure).not.toContain(String(worker));
    } finally {fs.rmSync(directory, { recursive: true, force: true });}
  }, 20_000);

  it.skipIf(process.platform === "win32")("releases a Stop whose child exits while the event loop is stalled past the grace", async () => {
    const controller = new AbortController();
    let childPid = 0;
    let output = "";
    let restoreInventory: (() => void) | undefined;
    const nativeKill = process.kill;
    const kill = vi.spyOn(process, "kill").mockImplementation((pid, signal) => {
      const sent = nativeKill(pid, signal);
      if (signal === "SIGTERM") {
        // Delaying this thread after SIGTERM keeps Node from reaping the child during the grace.
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, TERMINATION_GRACE_MS + 200);
      }
      return sent;
    });
    try {
      const result = await runBoundedCommand({
        command: nodeCommand(`setTimeout(()=>{},${FLOOD_LIFETIME_MS});console.log('ready:' + process.pid);`),
        workingDir: process.cwd(),
        logger,
        signal: controller.signal,
        onOutput: (stream, text) => {
          if (stream !== "stdout" || controller.signal.aborted) {return;}
          output += text;
          const ready = /ready:(\d+)\n/u.exec(output);
          if (!ready) {return;}
          childPid = Number(ready[1]);
          restoreInventory = scopeDarwinProcessInventory(childPid);
          controller.abort();
        },
      });

      expect(childPid).toBeGreaterThan(0);
      expect(result).toMatchObject({ error: "Cancelled", returnCode: 130 });
      expect(result.terminationLease).toBeUndefined();
      expect(kill.mock.calls.filter(([, signal]) => signal !== 0)).toEqual([[-childPid, "SIGTERM"]]);
      expect(stillRunning(childPid)).toBe(false);
    } finally {
      restoreInventory?.();
      kill.mockRestore();
    }
  }, 20_000);

  it("preserves a UTF-8 code point split across process chunks", async () => {
    let streamed = "";
    const result = await runBoundedCommand({
      command: nodeCommand(
        "const value=Buffer.from('😀');process.stdout.write(value.subarray(0,2));" +
        "setTimeout(()=>process.stdout.write(value.subarray(2)),25);"
      ),
      workingDir: process.cwd(),
      logger,
      onOutput: (_stream, text) => {streamed += text;},
    });

    expect(result.success).toBe(true);
    expect(streamed).toBe("😀");
    expect(result.output).toBe("😀");
  });

  // Room for a cold runner's process boots on top of the ladder's worst case.
  const COLD_BOOT_MARGIN_MS = 5_000;
  // How long the grandchild will wait for its cue, which is the longest a run can take to settle.
  const LATE_WRITE_WAIT_MS = WINDOWS_TERMINATION_WORST_CASE_MS + COLD_BOOT_MARGIN_MS;
  const MARKER_POLL_MS = 50;
  const SETTLED_MARKER = "settled";
  const LATE_WRITE_MARKER = "status.json";

  it("stops streaming when the exit grace settles inherited pipes", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "specwright-late-write-"));
    const script = path.join(__dirname, "fixtures", "late-write-child.cjs");
    const marker = path.join(dir, LATE_WRITE_MARKER);
    const observed = path.join(dir, "ready-observed");
    // Observed readiness bytes prove the inherited pipe, independently of platform-specific stat
    // predicates. Require an actual late-write outcome; native Windows verification remains required.
    const readRecord = (): { pid?: number; phase: string; outcome?: string; code?: string; message?: string; bytesWritten?: number; node: string; platform: string } | undefined =>
      fs.existsSync(marker) ? JSON.parse(fs.readFileSync(marker, "utf8")) : undefined;
    let streamed = "";
    let readyObserved = false;
    try {
      const result = await runBoundedCommand({
        command: `${shellQuote(process.execPath)} ${shellQuote(script)} ${shellQuote(dir)} ${LATE_WRITE_WAIT_MS}`,
        workingDir: process.cwd(),
        logger,
        onOutput: (stream, text) => {
          streamed += text;
          if (!readyObserved && stream === "stdout" && streamed.includes("ready\n")) {
            fs.writeFileSync(observed, "yes");
            readyObserved = true;
          }
        },
      });
      expect(result.success, `${result.error}\n${JSON.stringify(readRecord())}`).toBe(true);
      expect(readRecord()).toMatchObject({ phase: "waiting for settlement" });
      expect(readyObserved).toBe(true);
      expect(streamed).toBe("ready\n");
      const settledOutput = streamed;
      fs.writeFileSync(path.join(dir, SETTLED_MARKER), "yes");

      const record = await vi.waitFor(() => {
        const current = readRecord();
        if (current?.outcome === undefined) {
          if (current?.pid !== undefined && !stillRunning(current.pid)) {
            const completed = readRecord();
            if (completed?.outcome !== undefined) {return completed;}
            return { ...(completed ?? current), outcome: "exited", code: "FIXTURE_WRITER_EXITED", message: "Grandchild exited without recording its write completion" };
          }
          throw new Error(`Grandchild late write has not completed: ${JSON.stringify(current)}; runner stderr: ${result.error}`);
        }
        return current;
      }, { timeout: LATE_WRITE_WAIT_MS, interval: MARKER_POLL_MS });

      expect(record, JSON.stringify(record)).toMatchObject({ phase: "late write", outcome: "write-error" });
      // Pipe and socket backends can report peer closure differently. Setup failures and
      // unrelated write errors still fail with the recorded phase, code, and message.
      expect(["EPIPE", "ECONNRESET", "ENOTCONN"], JSON.stringify(record)).toContain(record.code);
      expect(record.bytesWritten).toBe(0);
      expect(streamed).toBe(settledOutput);
      expect(streamed).not.toContain("late");
    } finally {
      // Release the fixture even after a failed assertion, then observe its bounded exit before
      // removing any directory it could still use. Preserve the directory if cleanup cannot prove it.
      fs.writeFileSync(path.join(dir, SETTLED_MARKER), "yes");
      const pid = readRecord()?.pid;
      if (pid !== undefined) {
        await vi.waitFor(() => expect(stillRunning(pid), `Grandchild ${pid} did not exit; evidence: ${marker}`).toBe(false), { timeout: COLD_BOOT_MARGIN_MS, interval: MARKER_POLL_MS });
      }
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
    // The run has to settle before the observation can start, so the ceiling covers both.
  }, WINDOWS_TERMINATION_WORST_CASE_MS + LATE_WRITE_WAIT_MS);

  it("does not claim output was streamed when spawn fails before delivering a chunk", async () => {
    const result = await runBoundedCommand({
      command: nodeCommand("process.stdout.write('never')"),
      workingDir: path.join(process.cwd(), "missing-working-directory"),
      logger,
      onOutput: () => undefined,
    });

    expect(result.success).toBe(false);
    expect(result.error).not.toBe("");
    expect(result.outputStreamed).toBeUndefined();
  });

  it("ignores empty output chunks without notifying consumers", () => {
    const notify = vi.fn();
    const capture = new BoundedCommandOutput(notify);
    capture.onOutput("stdout", ""); capture.onOutput("stderr", "");
    expect(notify).not.toHaveBeenCalled();
    expect(capture.format()).toBe("");
  });

  it("keeps command diagnostics local while one capture retains the whole run", async () => {
    const capture = new BoundedCommandOutput(() => undefined);
    await runBoundedCommand({
      command: nodeCommand("process.stderr.write('first')"),
      workingDir: process.cwd(),
      logger,
      onOutput: capture.onOutput,
    });
    const second = await runBoundedCommand({
      command: nodeCommand("process.stderr.write('second');process.exitCode=1"),
      workingDir: process.cwd(),
      logger,
      onOutput: capture.onOutput,
    });

    expect(second.error).toBe("second");
    expect(capture.format()).toBe("firstsecond");
    // Two sequential real spawns pay node's start-up twice, and on Windows the exit grace twice.
  }, 20_000);
});

describe("configured executable boundaries", () => {
  it.each(["", "   ", "''", 'node "unfinished', "node 'unfinished"])("rejects an incomplete command %j", command => {
    expect(() => parseExecutableCommand(command)).toThrow(/empty|unfinished/);
  });

  it("preserves empty arguments and parses escaped spaces, quotes, and trailing backslashes", () => {
    expect(parseExecutableCommand(String.raw`node   one\ two \"three\" \'four\' "" C:\temp` + "\\")).toEqual({
      executable: "node", args: ["one two", '"three"', "'four'", "", "C:\\temp\\"],
    });
  });

  it.each(["npx", "npm exec", "npm exec --", "pnpm exec", "yarn --offline", "yarn run"])(
    "does not invent a package executable for %s", command => {
      expect(resolveExecutableCommand(command, os.tmpdir(), "linux")).toEqual(parseExecutableCommand(command));
    }
  );

  it.each(["tool.cmd", "tool.bat"])("refuses direct Windows shell shim %s", command => {
    expect(() => resolveExecutableCommand(command, os.tmpdir(), "win32")).toThrow("Windows command shims are not supported");
  });

  it("refuses malformed and absolute package shim targets", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "specwright-invalid-shim-"));
    const bin = path.join(root, "node_modules", ".bin");
    fs.mkdirSync(bin, { recursive: true });
    try {
      for (const body of ['echo no node target', 'node "%~dp0\\C:\\outside\\entry.js" %*', 'node "%~dp0//outside/entry.js" %*']) {
        fs.writeFileSync(path.join(bin, "invalid.cmd"), body);
        expect(() => resolveExecutableCommand("npx invalid", root, "win32")).toThrow("not installed");
      }
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });

  it("resolves npm exec without a separator from the installed package", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "specwright-npm-exec-"));
    const bin = path.join(root, "node_modules", ".bin");
    fs.mkdirSync(bin, { recursive: true });
    const target = path.join(bin, "tool");
    fs.writeFileSync(target, "#!/usr/bin/env node\n");
    try {
      expect(resolveExecutableCommand("npm exec tool --help", root, "linux"))
        .toEqual({ executable: fs.realpathSync(target), args: ["--help"] });
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });

  it("returns a bounded error for an empty command without starting a process", async () => {
    await expect(runBoundedCommand({ command: "  ", workingDir: os.tmpdir(), logger }))
      .resolves.toEqual({ success: false, output: "", error: "Command cannot be empty", returnCode: 1 });
  });
});
