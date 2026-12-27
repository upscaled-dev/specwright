import * as vscode from "vscode";
import { EXECUTION_ALREADY_RUNNING, ExecutionAlreadyRunningError } from "../core/execution-gateway";
import type { ExecutionGateway } from "../core/run-contracts";

const reserved = new WeakSet<ExecutionGateway>();

/** Reserve run preparation and presentation across editor and Testing entry points. */
export async function withRunUiReservation(gateway: ExecutionGateway, run: () => Promise<void>): Promise<void> {
  if (reserved.has(gateway) || gateway.running) {
    vscode.window.showWarningMessage(EXECUTION_ALREADY_RUNNING);
    return;
  }
  reserved.add(gateway);
  try {
    await run();
  } catch (error) {
    if (!(error instanceof ExecutionAlreadyRunningError)) {throw error;}
    vscode.window.showWarningMessage(error.message);
  } finally {
    reserved.delete(gateway);
  }
}

/** Check before opening UI because callers outside the reservation may have started the gateway. */
export function requireIdleGateway(gateway: ExecutionGateway): void {
  if (gateway.running) {throw new ExecutionAlreadyRunningError();}
}
