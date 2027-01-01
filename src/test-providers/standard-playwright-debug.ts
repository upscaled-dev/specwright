import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import * as vscode from "vscode";
import type { ProofDebugAttach } from "../core/standard-playwright/proof";

const SESSION_KEY = "specwrightPlaywrightProofSession";
const DETACH_MS = 2_000;

export function attachStandardPlaywrightDebugger(
  folder: vscode.WorkspaceFolder | undefined,
  run: vscode.TestRun,
  cancel: () => void,
): ProofDebugAttach {
  return async (target, signal) => {
    signal.throwIfAborted();
    const nonce = randomUUID();
    let owned: vscode.DebugSession | undefined;
    let terminated = false;
    let launchSettled = false;
    let stopped: Promise<void> | undefined;
    let trailingEnd: ReturnType<typeof setTimeout> | undefined;
    let departed!: (error?: Error) => void;
    let closed!: () => void;
    const departure = new Promise<Error | undefined>((resolve) => {departed = resolve;});
    const termination = new Promise<void>((resolve) => {closed = resolve;});
    const ownsRoot = (session: vscode.DebugSession): boolean =>
      session.parentSession === undefined && session.configuration[SESSION_KEY] === nonce;
    // js-debug exposes the inspected process under the attach root and auxiliary threads under that process.
    const owns = (session: vscode.DebugSession): boolean =>
      ownsRoot(session) || (session.parentSession !== undefined && ownsRoot(session.parentSession));
    const stop = (session: vscode.DebugSession): Promise<void> =>
      stopped ??= Promise.resolve(vscode.debug.stopDebugging(session));
    const remember = (session: vscode.DebugSession): void => {
      if (ownsRoot(session)) {owned = session;}
    };
    const finished = (): boolean => {
      if (signal.aborted) {return true;}
      try {return target.finished();}
      catch (error) {
        departed(error instanceof Error ? error : new Error(String(error)));
        return true;
      }
    };
    const adapterClosed = (error: Error): void => {
      if (finished()) {departed(); return;}
      // The reporter can receive a selected worker's final event after the adapter closes.
      trailingEnd ??= setTimeout(() => departed(finished() ? undefined : error), 150);
    };
    const onAbort = (): void => departed();
    signal.addEventListener("abort", onAbort, { once: true });
    const subscriptions = [
      vscode.debug.registerDebugAdapterTrackerFactory("*", {
        createDebugAdapterTracker(session) {
          if (!owns(session)) {return undefined;}
          remember(session);
          return {
            onWillReceiveMessage(message: { type?: string; command?: string }) {
              if (message.type !== "request") {return;}
              if ((message.command === "disconnect" || message.command === "terminate") && !finished()) {cancel();}
            },
            onError: adapterClosed,
          };
        },
      }),
      vscode.debug.onDidStartDebugSession(remember),
      vscode.debug.onDidTerminateDebugSession((session) => {
        if (!owns(session)) {return;}
        if (ownsRoot(session)) {
          terminated = true;
          closed();
        }
        adapterClosed(new Error("The debugger disconnected before the selected Playwright test completed."));
      }),
    ];
    const launch = Promise.resolve().then(() => vscode.debug.startDebugging(folder, {
      type: "node",
      request: "attach",
      name: "Debug Playwright Test",
      websocketAddress: target.url,
      restart: false,
      autoAttachChildProcesses: false,
      attachExistingChildren: false,
      sourceMaps: true,
      timeout: target.startupMs,
      [SESSION_KEY]: nonce,
    }, { testRun: run, suppressSaveBeforeStart: true })).finally(() => {launchSettled = true;});
    const ready = launch.then((accepted) => {
      if (!accepted) {throw new Error("VS Code declined to attach to the Playwright worker.");}
      return "ready" as const;
    });
    try {
      const started = await Promise.race([ready, departure]);
      const error = started === "ready" ? await departure : started;
      if (error) {throw error;}
    } catch (error) {
      if (!signal.aborted) {target.fail(error);}
      throw error;
    } finally {
      const detach = new AbortController();
      try {
        const deadline = delay(DETACH_MS, undefined, { signal: detach.signal }).catch(() => undefined);
        if (!owned && !launchSettled) {await Promise.race([launch.catch(() => undefined), deadline]);}
        if (owned && !terminated) {await Promise.race([stop(owned).then(() => termination), deadline]);}
      } finally {
        detach.abort();
        clearTimeout(trailingEnd);
        signal.removeEventListener("abort", onAbort);
        subscriptions.forEach((subscription) => subscription.dispose());
      }
    }
  };
}
