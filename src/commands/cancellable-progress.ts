import * as vscode from "vscode";
import type { Logger } from "../utils/logger";

export async function withCancellableProgress<T>(
  options: vscode.ProgressOptions,
  task: (progress: vscode.Progress<{ message?: string; increment?: number }>, signal: AbortSignal) => PromiseLike<T>,
  { controller = new AbortController(), window = vscode.window, logger }: {
    controller?: AbortController;
    logger?: Pick<Logger, "warn"> | undefined;
    window?: Pick<typeof vscode.window, "withProgress">;
  } = {}
): Promise<T> {
  return window.withProgress(options, async (progress, token) => {
    const subscription = token.onCancellationRequested(() => controller.abort());
    try {
      if (token.isCancellationRequested) {controller.abort();}
      return await task(progress, controller.signal);
    } finally {
      try {
        subscription.dispose();
      } catch {
        // Progress cleanup must preserve the operation's result, including uncertain writes.
        try {logger?.warn("Could not dispose the progress cancellation listener.");} catch { /* diagnostics are optional */ }
      }
    }
  });
}
