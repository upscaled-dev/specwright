import { execFile } from "node:child_process";
import * as fs from "node:fs/promises";
import { promisify } from "node:util";
import type { ProcessEntry, ProcessMember } from "./windows-process-tree";

const run = promisify(execFile);
const QUERY_TIMEOUT_MS = 1_500;
const MAX_PROCESSES = 8_192;
const MAX_OUTPUT_BYTES = 1024 * 1024;

export interface PosixProcess extends ProcessEntry {
  readonly groupId: number;
  readonly creationDate: number;
  readonly running: boolean;
  readonly ownerUid?: number | undefined;
}

function processVanished(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException).code;
  return code === "ENOENT" || code === "ESRCH";
}

async function readLinuxProcesses(): Promise<PosixProcess[]> {
  const entries: PosixProcess[] = [];
  const deadline = Date.now() + QUERY_TIMEOUT_MS;
  const directory = await fs.opendir("/proc");
  let count = 0;
  for await (const entry of directory) {
    if (!/^\d+$/.test(entry.name)) {continue;}
    if (++count > MAX_PROCESSES || Date.now() >= deadline) {throw new Error("Linux process inventory exceeded its limit");}
    try {entries.push(await readLinuxProcess(entry.name));}
    catch (error) {
      if (processVanished(error)) {continue;}
      throw error;
    }
  }
  return entries;
}

async function readLinuxProcess(name: string): Promise<PosixProcess> {
  const processPath = `/proc/${name}`;
  const stat = await fs.readFile(`${processPath}/stat`, "utf8");
  // The command name in parentheses can contain spaces or closing parentheses. The remaining
  // fields start at field 3 (state). Field 22 is the process start time in ticks since boot.
  const fields = stat.slice(stat.lastIndexOf(")") + 2).trim().split(/\s+/);
  const pid = Number(name);
  const parentPid = Number(fields[1]);
  const groupId = Number(fields[2]);
  const creationDate = Number(fields[19]);
  if (![parentPid, groupId, creationDate].every(Number.isSafeInteger)) {
    throw new Error("Linux process inventory returned an invalid process row");
  }
  const ownerUid = pid === groupId ? (await fs.stat(processPath)).uid : undefined;
  return { pid, parentPid, groupId, creationDate, running: fields[0] !== "Z", ownerUid };
}

/** One bounded POSIX process inventory, including independently detached child groups. */
export async function readPosixProcesses(): Promise<readonly PosixProcess[]> {
  if (process.platform === "linux") {return readLinuxProcesses();}
  const { stdout } = await run("/bin/ps", ["-ax", "-o", "pid=", "-o", "ppid=", "-o", "pgid=", "-o", "uid=", "-o", "state=", "-o", "lstart="], {
    timeout: QUERY_TIMEOUT_MS, killSignal: "SIGKILL", maxBuffer: MAX_OUTPUT_BYTES,
    env: { ...process.env, LC_ALL: "C", TZ: "UTC" },
  });
  return stdout.trim().split("\n").map((line) => {
    const match = line.trim().match(/^(\d+)\s+(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(.+)$/);
    const creationDate = Date.parse(`${match?.[6] ?? ""} UTC`);
    if (!match || !Number.isFinite(creationDate)) {throw new Error("POSIX process inventory returned an invalid process row");}
    return { pid: Number(match[1]), parentPid: Number(match[2]), groupId: Number(match[3]), ownerUid: Number(match[4]),
      creationDate, running: !String(match[5]).startsWith("Z") };
  });
}

/** An adopted same-user worker can no longer be linked to its launcher. */
export async function possibleLateOrphan(
  root: PosixProcess,
  before: readonly PosixProcess[],
  after: readonly PosixProcess[],
  owned: readonly Pick<ProcessEntry, "pid">[],
  trackedBefore: readonly ProcessMember[] = []
): Promise<boolean> {
  if (root.ownerUid === undefined) {return false;}
  const earlier = new Map(before.map((row) => [row.pid, row]));
  const adopters = new Set([1]);
  // macOS reparents orphans to PID 1. Linux may reparent them to an ancestor subreaper.
  if (process.platform !== "darwin") {
    const adoptedBy = new Map<number, number>();
    let ancestor = earlier.get(root.parentPid);
    while (ancestor && !adoptedBy.has(ancestor.pid)) {
      adoptedBy.set(ancestor.pid, ancestor.creationDate);
      ancestor = earlier.get(ancestor.parentPid);
    }
    for (const { pid, creationDate } of after) {
      if (adoptedBy.get(pid) === creationDate) {adopters.add(pid);}
    }
  }
  const ownedPids = new Set(owned.map(({ pid }) => pid));
  const earlierGroups = new Set(before.map(({ groupId }) => groupId));
  const trackedGroups = new Set(trackedBefore.flatMap(({ pid, creationDate }) => {
    const row = earlier.get(pid);
    return row !== undefined && row.creationDate === creationDate ? [row.groupId] : [];
  }));
  const live = new Map(after.filter(({ running }) => running).map((row) => [row.pid, row]));
  const couldContainAdoptedWorker = (groupId: number): boolean => {
    const leader = live.get(groupId);
    if (!trackedGroups.has(groupId)) {return !earlierGroups.has(groupId) && leader === undefined;}
    // A live, different leader is evidence that the numeric group ID was reused.
    return leader === undefined || (leader.groupId === groupId && leader.creationDate === earlier.get(groupId)?.creationDate);
  };
  const candidates = after.filter((row) => row.running &&
    (row.pid === row.groupId || couldContainAdoptedWorker(row.groupId)) &&
    row.creationDate >= root.creationDate && earlier.get(row.pid)?.creationDate !== row.creationDate &&
    adopters.has(row.parentPid) && !ownedPids.has(row.pid));
  const deadline = Date.now() + QUERY_TIMEOUT_MS;
  for (const { pid, ownerUid } of candidates) {
    if (ownerUid === root.ownerUid) {return true;}
    // Linux inventory reads the UID eagerly only for group leaders. Check ownership lazily for
    // plausible adopted workers in a newly visible or previously tracked group.
    if (ownerUid !== undefined || process.platform !== "linux") {continue;}
    if (Date.now() >= deadline) {throw new Error("Process ownership checks exceeded their limit.");}
    try {
      if ((await fs.stat(`/proc/${pid}`)).uid === root.ownerUid) {return true;}
    } catch (error) {
      if (!processVanished(error)) {throw new Error("The owner of a newly adopted process could not be read.");}
    }
  }
  return false;
}
