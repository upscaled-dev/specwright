import { afterEach, describe, expect, it, vi } from "vitest";
import { possibleLateOrphan, readPosixProcesses, type PosixProcess } from "../../core/posix-process-tree";

const { readPs, opendir, readFile, stat } = vi.hoisted(() => ({ readPs: vi.fn(), opendir: vi.fn(), readFile: vi.fn(), stat: vi.fn() }));
vi.mock("node:util", async (original) => ({ ...await original<typeof import("node:util")>(), promisify: () => readPs }));
vi.mock("node:fs/promises", async (original) => ({ ...await original<typeof import("node:fs/promises")>(), opendir, readFile, stat }));

function list(names: readonly string[]): void {
  opendir.mockResolvedValue({
    async *[Symbol.asyncIterator]() {
      for (const name of names) {yield { name };}
    },
  });
}

describe("POSIX process inventory", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.resetAllMocks();
  });

  it("reads macOS groups and UTC creation times, including zombies, without relying on the caller's locale", async () => {
    vi.spyOn(process, "platform", "get").mockReturnValue("darwin");
    readPs.mockResolvedValue({ stdout: [
      " 30 24 30 501 S  Tue Dec 29 03:24:00 2026", " 32 30 32 502 Z+ Tue Dec 29 03:25:00 2026", "",
    ].join("\n") });

    await expect(readPosixProcesses()).resolves.toEqual([
      { pid: 30, parentPid: 24, groupId: 30, ownerUid: 501, creationDate: Date.UTC(2026, 11, 29, 3, 24), running: true },
      { pid: 32, parentPid: 30, groupId: 32, ownerUid: 502, creationDate: Date.UTC(2026, 11, 29, 3, 25), running: false },
    ]);
    expect(readPs).toHaveBeenCalledWith("/bin/ps", expect.arrayContaining(["pgid=", "lstart="]),
      expect.objectContaining({ env: expect.objectContaining({ LC_ALL: "C", TZ: "UTC" }) }));
  });

  it.each(["", "30 24 30 501 R invalid date", "30 30 R Tue Dec 29 03:24:00 2026"])(
    "rejects an invalid macOS process table %j", async (stdout) => {
      vi.spyOn(process, "platform", "get").mockReturnValue("darwin");
      readPs.mockResolvedValue({ stdout });
      await expect(readPosixProcesses()).rejects.toThrow("invalid process row");
    }
  );

  it("reads Linux /proc without ps and skips processes that exited during inventory", async () => {
    vi.spyOn(process, "platform", "get").mockReturnValue("linux");
    list(["self", "30", "32", "33", "34"]);
    stat.mockResolvedValue({ uid: 501 });
    const fields = "0 ".repeat(16);
    readFile.mockResolvedValueOnce(`30 (helper with a ) character) S 24 30 ${fields}4527 0`)
      .mockRejectedValueOnce(Object.assign(new Error("exited"), { code: "ENOENT" }))
      .mockRejectedValueOnce(Object.assign(new Error("exited"), { code: "ESRCH" }))
      .mockResolvedValueOnce(`34 (exited helper) Z 30 34 ${fields}4528 0`);

    await expect(readPosixProcesses()).resolves.toEqual([
      { pid: 30, parentPid: 24, groupId: 30, ownerUid: 501, creationDate: 4527, running: true },
      { pid: 34, parentPid: 30, groupId: 34, ownerUid: 501, creationDate: 4528, running: false },
    ]);
    expect(readPs).not.toHaveBeenCalled();
  });

  it("rejects unreadable or malformed Linux rows", async () => {
    vi.spyOn(process, "platform", "get").mockReturnValue("linux");
    list(["30"]);
    readFile.mockRejectedValueOnce(Object.assign(new Error("access denied"), { code: "EACCES" }))
      .mockResolvedValueOnce("30 (helper) S 24 30");

    await expect(readPosixProcesses()).rejects.toThrow("access denied");
    await expect(readPosixProcesses()).rejects.toThrow("invalid process row");
  });

  it("bounds the Linux process inventory by time and count", async () => {
    vi.spyOn(process, "platform", "get").mockReturnValue("linux");
    list(["30"]);
    const now = vi.spyOn(Date, "now").mockReturnValueOnce(0).mockReturnValue(1501);
    await expect(readPosixProcesses()).rejects.toThrow("exceeded its limit");

    now.mockReturnValue(0);
    list(Array.from({ length: 8_193 }, (_, index) => String(index + 1)));
    stat.mockResolvedValue({ uid: 501 });
    readFile.mockResolvedValue(`30 (helper) S 24 30 ${"0 ".repeat(16)}4527 0`);
    await expect(readPosixProcesses()).rejects.toThrow("exceeded its limit");
    expect(readFile).toHaveBeenCalledTimes(8_192);
  });

  it("limits late-orphan ambiguity to new same-user leaders adopted during the stop window", async () => {
    vi.spyOn(process, "platform", "get").mockReturnValue("linux");
    const root: PosixProcess = { pid: 14, parentPid: 12, groupId: 14, ownerUid: 501, creationDate: 3, running: true };
    const ancestor = { ...root, pid: 12, parentPid: 1, groupId: 10, creationDate: 2 };
    const orphan = { ...root, pid: 21, parentPid: 12, groupId: 21, creationDate: 4 };
    const before = [root, ancestor];
    expect(await possibleLateOrphan(root, before, [ancestor, orphan], [])).toBe(true);
    expect(await possibleLateOrphan(root, before, [{ ...orphan, parentPid: 1 }], [])).toBe(true);
    expect(await possibleLateOrphan(root, [...before, orphan], [ancestor, orphan], [])).toBe(false);
    expect(await possibleLateOrphan(root, before, [ancestor, orphan], [orphan])).toBe(false);
    const unrelated = [
      { ...orphan, ownerUid: 502 }, { ...orphan, parentPid: 11 }, { ...orphan, groupId: ancestor.groupId },
      { ...orphan, running: false }, { ...orphan, creationDate: 1 },
    ];
    expect(await possibleLateOrphan(root, before, [ancestor, ...unrelated], [])).toBe(false);
    expect(await possibleLateOrphan(root, before, [{ ...ancestor, creationDate: 9 }, orphan], [])).toBe(false);
  });

  it.each(["linux", "darwin"] as const)("recognizes an adopted worker whose new group has lost its leader on %s", async (platform) => {
    vi.spyOn(process, "platform", "get").mockReturnValue(platform);
    stat.mockResolvedValue({ uid: 501 });
    const root: PosixProcess = { pid: 14, parentPid: 12, groupId: 14, ownerUid: 501, creationDate: 3, running: true };
    const worker: PosixProcess = {
      ...root, pid: 22, parentPid: 1, groupId: 21, creationDate: 4, ownerUid: platform === "darwin" ? 501 : undefined,
    };

    expect(await possibleLateOrphan(root, [root], [worker], [])).toBe(true);
    expect(stat).toHaveBeenCalledTimes(platform === "linux" ? 1 : 0);
    stat.mockClear();
    const olderGroup = { ...worker, pid: 23, creationDate: 2 };
    expect(await possibleLateOrphan(root, [root, olderGroup], [worker], [])).toBe(false);
    expect(await possibleLateOrphan(root, [root], [worker, { ...worker, pid: 21, parentPid: 10 }], [])).toBe(false);
    expect(stat).not.toHaveBeenCalled();
    if (platform === "linux") {
      stat.mockResolvedValueOnce({ uid: 502 }).mockRejectedValueOnce(Object.assign(new Error("exited"), { code: "ENOENT" }));
      expect(await possibleLateOrphan(root, [root], [worker], [])).toBe(false);
      expect(await possibleLateOrphan(root, [root], [worker], [])).toBe(false);
      stat.mockRejectedValueOnce(new Error("access denied"));
      await expect(possibleLateOrphan(root, [root], [worker], [])).rejects.toThrow("owner of a newly adopted process");
    }
  });

  it("recognizes new adopted workers from tracked original and detached groups", async () => {
    const root: PosixProcess = { pid: 14, parentPid: 12, groupId: 14, ownerUid: 501, creationDate: 3, running: true };
    const launcher = { ...root, pid: 21, parentPid: root.pid, groupId: 21, creationDate: 4 };
    const worker = { ...root, pid: 22, parentPid: 1, groupId: launcher.groupId, creationDate: 5 };
    const before = [root, launcher];
    const tracked = [root, launcher];

    expect(await possibleLateOrphan(root, before, [worker], [], tracked)).toBe(true);
    expect(await possibleLateOrphan(root, before, [{ ...worker, groupId: root.groupId }], [], tracked)).toBe(true);
    expect(await possibleLateOrphan(root, before, [worker, launcher], [], tracked)).toBe(true);
    expect(await possibleLateOrphan(root, before, [worker], [], [root])).toBe(false);
    expect(await possibleLateOrphan(root, before, [worker, { ...launcher, creationDate: 6 }], [], tracked)).toBe(false);
    expect(await possibleLateOrphan(root, before, [worker], [], [root, { ...launcher, creationDate: 6 }])).toBe(false);
  });
});
