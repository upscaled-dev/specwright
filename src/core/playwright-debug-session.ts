import * as fs from "node:fs";
import type * as vscode from "vscode";
import type { TestExecutionOptions } from "../types/index";
import type { Logger } from "../utils/logger";
import { errMsg } from "../utils/text";
import { BreakpointMirror } from "./breakpoint-mirror";
import type { resolveExecutableCommand } from "./bounded-command-runner";
import { reportRunProgress } from "./run-progress";

export class PlaywrightDebugSession {
  constructor(
    private readonly debug: typeof vscode.debug,
    private readonly logger: Logger,
    private readonly timings: { readonly debugWatchdogPollMs: number; readonly debugWatchdogGraceMs: number },
    private readonly commandResolver: typeof resolveExecutableCommand,
    // Eager subscription initializes VS Code's breakpoints before first use.
    private readonly mirror = BreakpointMirror.create(debug)
  ) {}

  public async launch(
    options: TestExecutionOptions,
    workingDir: string,
    specPaths: readonly string[],
    prepare: () => { playwrightCommand: string; folder: vscode.WorkspaceFolder | undefined }
  ): Promise<void> {
    const mirrorId = this.mirror.mirrorBreakpoints(options.filePath, specPaths);
    try {
      const { playwrightCommand, folder } = prepare();
      // Cancelled before launch: nothing will ever terminate, so release the mirror here.
      if (options.signal?.aborted) {
        this.mirror.release(mirrorId);
        return;
      }

      const debugCommand = this.commandResolver(playwrightCommand, workingDir);
      reportRunProgress(options.progress, { phase: "running" });
      // Attach VS Code's JS debugger to Playwright's workers so step breakpoints are hit.
      const started = await this.debug.startDebugging(folder, {
        type: "node",
        request: "launch",
        name: "Debug Playwright-BDD Scenario",
        runtimeExecutable: debugCommand.executable,
        runtimeArgs: [...debugCommand.args],
        console: "integratedTerminal",
        autoAttachChildProcesses: true,
        cwd: workingDir,
        ...(options.jsonReportPath
          ? { env: { PLAYWRIGHT_JSON_OUTPUT_NAME: options.jsonReportPath } }
          : {}),
        [BreakpointMirror.SESSION_KEY]: mirrorId,
      });

      if (!started) {
        throw new Error("VS Code declined to start the debug session");
      }

      if (options.waitForSessionEnd) {
        // The testing service treats a Debug-kind run as finished when its handler resolves;
        // resolving at session start tears the run down before the debuggee attaches.
        await this.waitForDebugCompletion(mirrorId, options.jsonReportPath, options.signal);
      }
    } catch (error) {
      this.mirror.release(mirrorId);
      throw error;
    }
  }

  public async dispose(): Promise<void> {
    const results = await this.mirror.shutdown();
    for (const result of results) {
      if (!result.confirmed) {
        this.logger.error(result.failure);
      }
    }
  }

  /**
   * Wait for the debug session to settle. Normally the mirror releases when the last
   * child debug session terminates. That chain can wedge; pnpm process trees leave a
   * debug-attached child (web server, extra node layer) alive, or no child session
   * ever attaches, so when a JSON report path is in play, watch for the report file:
   * Playwright writes it only AFTER the tests finish (a paused breakpoint delays it,
   * so the watchdog can never fire mid-debug). Once it appears, give natural teardown
   * a grace period, then force the session down.
   */
  private async waitForDebugCompletion(
    mirrorId: string,
    reportPath: string | undefined,
    signal?: AbortSignal
  ): Promise<void> {
    let finished = false;
    // A debug session names no process a later probe could find, so it never blocks admission.
    const settle = (result: Awaited<ReturnType<BreakpointMirror["forceStop"]>>): void => {
      if (!result.confirmed) {this.releaseUnconfirmed(result.failure);}
    };
    const released = this.mirror.waitForRelease(mirrorId).then((result) => {
      finished = true;
      settle(result);
    });
    let force: Promise<void> | undefined;
    const forceStop = (): Promise<void> => {
      force ??= this.mirror.forceStop(mirrorId).then(settle);
      return force;
    };
    let resolveAbort: (() => void) | undefined;
    const aborted = new Promise<void>((resolve) => {
      resolveAbort = () => {
        forceStop().then(resolve, (error) => {
          this.releaseUnconfirmed(`Debug-session termination failed: ${errMsg(error)}`);
          resolve();
        });
      };
      signal?.addEventListener("abort", resolveAbort, { once: true });
      if (signal?.aborted) {resolveAbort();}
    });
    if (!reportPath) {
      try {await Promise.race([released, aborted]); return;}
      finally {
        finished = true;
        if (resolveAbort) {signal?.removeEventListener("abort", resolveAbort);}
      }
    }

    const delay = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
    const reportExists = async (): Promise<boolean> => {
      try {
        await fs.promises.access(reportPath);
        return true;
      } catch {
        return false;
      }
    };
    const watchdog = (async (): Promise<void> => {
      while (true) {
        if (finished) {return;}
        if (await reportExists()) {break;}
        if (finished) {return;}
        await delay(this.timings.debugWatchdogPollMs);
      }
      if (finished) {return;}
      await delay(this.timings.debugWatchdogGraceMs);
      if (finished) {return;}
      this.logger.info(
        "Debug session did not settle after the JSON report was written; forcing teardown",
        { mirrorId, reportPath }
      );
      return forceStop();
    })();
    try {
      await Promise.race([released, aborted, watchdog]);
    } finally {
      finished = true;
      if (resolveAbort) {signal?.removeEventListener("abort", resolveAbort);}
    }
  }

  /** Only a proven survivor blocks admission; anything less is released with its reason logged. */
  private releaseUnconfirmed(failure: string): void {
    this.logger.warn(`${failure} Test execution was not blocked because no leftover process could ` +
      "be identified. If Playwright or debug processes remain, end them before the next run.");
  }
}
