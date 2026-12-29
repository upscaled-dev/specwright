import * as fs from "node:fs";
import type * as vscode from "vscode";
import type { TestExecutionOptions } from "../types/index";
import type { Logger } from "../utils/logger";
import { errMsg } from "../utils/text";
import { BreakpointMirror, type DebugTerminationResult } from "./breakpoint-mirror";
import type { resolveExecutableCommand } from "./bounded-command-runner";
import type { TerminationLease } from "./execution-admission";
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
    prepare: () => {
      playwrightCommand: string;
      folder: vscode.WorkspaceFolder | undefined;
      verifySnapshot: () => void;
    }
  ): Promise<TerminationLease | undefined> {
    const mirrorId = this.mirror.mirrorBreakpoints(options.filePath, specPaths);
    try {
      const { playwrightCommand, folder, verifySnapshot } = prepare();
      if (options.progress?.requireCurrentCheckout) {await options.progress.requireCurrentCheckout([options.filePath]);}
      verifySnapshot();
      // Cancelled before launch: nothing will ever terminate, so release the mirror here.
      if (options.signal?.aborted) {
        this.mirror.release(mirrorId);
        return undefined;
      }

      const debugCommand = this.commandResolver(playwrightCommand, workingDir);
      reportRunProgress(options.progress, { phase: "running" });
      if (options.signal?.aborted) {
        this.mirror.release(mirrorId);
        return undefined;
      }
      // Attach VS Code's JS debugger to Playwright's workers so step breakpoints are hit.
      const start = () => this.debug.startDebugging(folder, {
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

      // A debug run from Testing owns the session until completion, including while VS Code's
      // launch promise is pending.
      const result = options.waitForSessionEnd
        ? await this.waitForDebugCompletion(mirrorId, start, options.jsonReportPath, options.signal)
        : await this.startDebugging(mirrorId, start, () => this.mirror.forceStop(mirrorId));
      if (result?.confirmed === false) {
        this.logger.error(result.failure);
        return { kind: "unconfirmed-stop", failure: result.failure };
      }
      return undefined;
    } catch (error) {
      this.mirror.release(mirrorId);
      throw error;
    }
  }

  private async startDebugging(
    mirrorId: string,
    launch: () => PromiseLike<boolean>,
    stop: () => Promise<DebugTerminationResult>
  ): Promise<DebugTerminationResult | undefined> {
    try {
      if (!await launch()) {throw new Error("VS Code declined to start the debug session");}
      return undefined;
    } catch (error) {
      if (this.mirror.hasTrackedSessions(mirrorId)) {
        const termination = await stop();
        if (!termination.confirmed) {return termination;}
      } else {this.mirror.release(mirrorId);}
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
    launch: () => PromiseLike<boolean>,
    reportPath: string | undefined,
    signal?: AbortSignal
  ): Promise<DebugTerminationResult> {
    let finished = false;
    const released = this.mirror.waitForRelease(mirrorId);
    let force: Promise<DebugTerminationResult> | undefined;
    const forceStop = (): Promise<DebugTerminationResult> => {
      force ??= this.mirror.forceStop(mirrorId).catch((error: unknown): DebugTerminationResult => ({
        confirmed: false,
        failure: `Debug-session termination failed: ${errMsg(error)}`,
      }));
      return force;
    };
    let resolveAbort: (() => void) | undefined;
    const aborted = new Promise<DebugTerminationResult>((resolve, reject) => {
      resolveAbort = () => {forceStop().then(resolve, reject);};
      signal?.addEventListener("abort", resolveAbort, { once: true });
      if (signal?.aborted) {resolveAbort();}
    });
    const delay = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
    const reportExists = async (file: string): Promise<boolean> => {
      try {
        await fs.promises.access(file);
        return true;
      } catch {
        return false;
      }
    };
    const watchdog = (file: string): Promise<DebugTerminationResult> => new Promise((resolve, reject) => {
      const watchReport = async (): Promise<void> => {
        while (true) {
          if (finished) {return;}
          if (await reportExists(file)) {break;}
          if (finished) {return;}
          await delay(this.timings.debugWatchdogPollMs);
        }
        if (finished) {return;}
        await delay(this.timings.debugWatchdogGraceMs);
        if (finished) {return;}
        this.logger.info(
          "Debug session did not settle after the JSON report was written; forcing teardown",
          { mirrorId, reportPath: file }
        );
        resolve(await forceStop());
      };
      watchReport().catch(reject);
    });
    try {
      const started = this.startDebugging(mirrorId, launch, forceStop).then((result) => result ??
        (reportPath && !finished ? Promise.race([released, watchdog(reportPath)]) : released));
      return await Promise.race([started, aborted]);
    } finally {
      finished = true;
      if (resolveAbort) {signal?.removeEventListener("abort", resolveAbort);}
    }
  }
}
