import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { EventEmitter } from "node:events";
import type { ChildProcess } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { build } from "esbuild";
import { playwrightCliInvocation, stopPlaywrightCli, PLAYWRIGHT_STOP_ACCEPTED, PLAYWRIGHT_STOP_REQUEST,
  PLAYWRIGHT_STOP_GRACE_MS } from "../../core/playwright-cli-cancellation";
import { runBoundedCommand } from "../../core/bounded-command-runner";
import { Logger } from "../../utils/logger";
import { provePlaywrightCancellation } from "../helpers/playwright-cancellation";
import { scopeDarwinProcessInventory } from "./helpers/darwin-fixture-inventory";

vi.mock("node:fs", async (importOriginal) => ({ ...await importOriginal<typeof import("node:fs")>() }));

/** A project whose installed Playwright CLI is the given script. */
function projectWithCli(script: readonly string[]): string {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "specwright-fake-cli-"));
  const bin = path.join(directory, "node_modules", ".bin");
  fs.mkdirSync(bin, { recursive: true });
  fs.writeFileSync(path.join(bin, "playwright"), script.join("\n"));
  return directory;
}

describe("Playwright cooperative CLI cancellation", () => {
  beforeAll(async () => {
    const root = path.resolve(__dirname, "../../..");
    await build({ entryPoints: [path.join(root, "src/core/playwright-cli-bootstrap.ts")],
      outfile: path.join(root, "dist/playwright-cli-bootstrap.js"), bundle: true,
      platform: "node", format: "cjs" });
  });
  it("tears down the populated resource test, exits its worker and admits the next named run",
    () => provePlaywrightCancellation(), 90_000);
  it.skipIf(process.platform === "win32")("reaps a grandchild left behind by an acknowledged clean stop", async () => {
    // The leftover holds no inherited pipe, so the CLI closes cleanly while it is still running. Its
    // own lifetime bounds it if the reap never comes.
    const directory = projectWithCli([
      'const leftover = require("node:child_process").spawn(process.execPath,',
      '  ["-e", "setTimeout(() => {}, 30000)"], { stdio: "ignore" });',
      "leftover.unref();",
      "const alive = setInterval(() => {}, 1000);",
      'process.on("SIGINT", () => { clearInterval(alive); process.exitCode = 130; });',
      'console.log("leftover:" + process.pid + ":" + leftover.pid);',
    ]);
    const controller = new AbortController();
    let leftover = 0;
    let restoreInventory: (() => void) | undefined;
    const timeout = setTimeout(() => controller.abort(), 10_000);
    try {
      let output = "";
      const result = await runBoundedCommand({
        command: "npx playwright test", workingDir: directory, logger: Logger.create(), signal: controller.signal,
        onOutput: (_stream, text) => {
          output += text;
          const ready = /leftover:(\d+):(\d+)\n/u.exec(output);
          if (!ready || leftover > 0 || controller.signal.aborted) {return;}
          leftover = Number(ready[2]);
          restoreInventory = scopeDarwinProcessInventory(Number(ready[1]));
          controller.abort();
        },
      });

      expect(leftover, output + result.error).toBeGreaterThan(0);
      expect(result).toMatchObject({ error: "Cancelled", returnCode: 130 });
      expect(result.terminationLease).toBeUndefined();
      expect(() => process.kill(leftover, 0)).toThrow("ESRCH");
    } finally {
      clearTimeout(timeout);
      restoreInventory?.();
      if (leftover > 0) {try {process.kill(leftover, "SIGKILL");} catch { /* already reaped */ }}
      fs.rmSync(directory, { recursive: true, force: true });
    }
  }, 30_000);
  it.skipIf(process.platform === "win32")("gives a cooperative CLI that reads stdin an immediate end of input", async () => {
    // Only the cooperative launch has a control channel, so the reported state proves the path taken.
    const directory = projectWithCli([
      'process.stdin.resume().on("end", () => console.log("end of input, channel " + process.connected));',
    ]);
    try {
      const result = await runBoundedCommand({
        command: "npx playwright test", workingDir: directory, logger: Logger.create(),
        signal: AbortSignal.timeout(5_000),
      });
      expect(result).toMatchObject({ success: true, output: "end of input, channel true\n" });
    } finally {
      fs.rmSync(directory, { recursive: true, force: true });
    }
  }, 20_000);
  it.runIf(process.env["SPECWRIGHT_BROWSER_CANCELLATION_ACCEPTANCE"] === "1")(
    "tears down the populated browser test, exits its worker and admits the next named run",
    () => provePlaywrightCancellation({ withBrowser: true }), 90_000);
});

class FakeCli extends EventEmitter {
  public connected = true;
  public send = vi.fn((_message: string, callback: (error: Error | null) => void) => callback(null));
}

describe("cooperative stop evidence", () => {
  afterEach(() => {vi.useRealTimers(); vi.restoreAllMocks();});

  it.each([0, 130])("requires a requested acknowledgement and complete CLI close with code %i", async (code) => {
    const cli = new FakeCli();
    cli.emit("message", PLAYWRIGHT_STOP_ACCEPTED);
    const stopped = stopPlaywrightCli(cli as unknown as ChildProcess);
    expect(cli.send).toHaveBeenCalledWith(PLAYWRIGHT_STOP_REQUEST, expect.any(Function));
    cli.emit("message", PLAYWRIGHT_STOP_ACCEPTED);
    cli.emit("close", code, null);
    await expect(stopped).resolves.toBe(true);
    expect(cli.listenerCount("message")).toBe(0);
  });

  it.each([
    ["unsolicited acknowledgement", false, 0, null],
    ["failed CLI exit", true, 1, null],
    ["forced exit", true, null, "SIGTERM"],
  ] as const)("requires fallback after %s", async (_reason, accepted, code, signal) => {
    const cli = new FakeCli();
    cli.emit("message", PLAYWRIGHT_STOP_ACCEPTED);
    const stopped = stopPlaywrightCli(cli as unknown as ChildProcess);
    if (accepted) {cli.emit("message", PLAYWRIGHT_STOP_ACCEPTED);}
    cli.emit("close", code, signal);
    await expect(stopped).resolves.toBe(false);
  });

  it.each([false, true])("bounds a stop that never closes (acknowledged: %s)", async (accepted) => {
    vi.useFakeTimers();
    const cli = new FakeCli();
    const stopped = stopPlaywrightCli(cli as unknown as ChildProcess);
    if (accepted) {cli.emit("message", PLAYWRIGHT_STOP_ACCEPTED);}
    await vi.advanceTimersByTimeAsync(PLAYWRIGHT_STOP_GRACE_MS);
    await expect(stopped).resolves.toBe(false);
    expect(cli.eventNames()).toEqual([]);
  });

  it.each(["disconnect", "error"])("falls back when the control channel reports %s", async (event) => {
    const cli = new FakeCli();
    const stopped = stopPlaywrightCli(cli as unknown as ChildProcess);
    cli.emit(event, new Error("channel failed"));
    await expect(stopped).resolves.toBe(false);
  });
});


describe("CLI bridge availability", () => {
  afterEach(() => { vi.restoreAllMocks(); });
  it("declines an invocation when the workspace has no Playwright CLI", () => {
    expect(playwrightCliInvocation(undefined, ["test"])).toBeUndefined();
  });
  it("declines an invocation when neither packaged nor development bridge exists", () => {
    vi.spyOn(fs, "existsSync").mockReturnValue(false);
    expect(playwrightCliInvocation("/workspace/node_modules/playwright/cli.js", ["test"])).toBeUndefined();
  });
});

describe("CLI control channel races", () => {
  it("does not send to a disconnected child", async () => {
    const cli = new FakeCli();
    cli.connected = false;
    await expect(stopPlaywrightCli(cli as unknown as ChildProcess)).resolves.toBe(false);
    expect(cli.send).not.toHaveBeenCalled();
    expect(cli.eventNames()).toEqual([]);
  });
  it("ignores unrelated messages and falls back when sending fails", async () => {
    const cli = new FakeCli();
    cli.send.mockImplementation((_message, callback) => {
      cli.emit("message", { kind: "worker-ready" });
      callback(new Error("channel closed"));
    });
    await expect(stopPlaywrightCli(cli as unknown as ChildProcess)).resolves.toBe(false);
    expect(cli.eventNames()).toEqual([]);
  });
  it("keeps a completed clean stop when a delayed send callback reports failure", async () => {
    const cli = new FakeCli();
    let completeSend!: (error: Error | null) => void;
    cli.send.mockImplementation((_message, callback) => { completeSend = callback; });
    const stopped = stopPlaywrightCli(cli as unknown as ChildProcess);
    cli.emit("message", PLAYWRIGHT_STOP_ACCEPTED);
    cli.emit("close", 0, null);
    completeSend(new Error("late channel failure"));
    await expect(stopped).resolves.toBe(true);
    expect(cli.eventNames()).toEqual([]);
  });
});
