import { vi } from "vitest";
import * as processes from "../../../core/posix-process-tree";

/** Scope the native census to a fixture whose processes all stay in one group. */
export function scopeDarwinProcessInventory(groupId: number): (() => void) | undefined {
  if (process.platform !== "darwin") {return undefined;}
  const read = processes.readPosixProcesses;
  const inventory = vi.spyOn(processes, "readPosixProcesses").mockImplementation(async () =>
    (await read()).filter((row) => row.groupId === groupId));
  return () => inventory.mockRestore();
}
