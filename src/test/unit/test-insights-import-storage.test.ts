import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { TestInsightsHistory } from "../../test-insights/history";
import { readImportedPlaywrightReport } from "../../test-insights/playwright-report-import";
import { utcDay } from "../../webview/test-insights-protocol";

vi.mock("node:fs/promises", { spy: true });

const blocked = Object.assign(new Error("file locked"), { code: "EBUSY" });

async function workspace() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "specwright-import-"));
  const input = path.join(root, "external.json");
  const directory = path.join(root, "history");
  const report = {
    config: { projects: [{ id: "mobile" }] }, errors: [],
    stats: { startTime: new Date().toISOString(), duration: 120, expected: 1, unexpected: 0, skipped: 0, flaky: 0 },
    suites: [{ specs: [{ title: "View invoice", file: "billing.spec.ts", line: 8, tests: [{
      projectId: "mobile", projectName: "Mobile", expectedStatus: "passed", results: [{ status: "passed", duration: 17 }],
    }] }] }],
  };
  await fs.writeFile(input, JSON.stringify(report));
  const run = await readImportedPlaywrightReport(input);
  const history = new TestInsightsHistory(directory, () => 0, vi.fn());
  const day = utcDay(run.startedAt);
  return { history, run, directory, root, period: { from: day, through: day } };
}

afterEach(() => {vi.resetAllMocks();});

it("reuses validated totals and re-reads only changed files in Overview", async () => {
  const { history, run, directory, root } = await workspace();
  try {
    await history.record({ ...run, id: "00000000-0000-4000-8000-000000000001", startedAt: run.startedAt - 1,
      importFingerprint: "b".repeat(64) });
    await history.record(run);
    vi.mocked(fs.open).mockClear();
    await expect(history.overview(1)).resolves.toMatchObject({ recent: [{ id: run.id }],
      totals: { executed: 1, failures: 0 } });
    await history.overview(3);
    expect(fs.open).toHaveBeenCalledTimes(1);
    await fs.writeFile(path.join(directory, run.id + ".json"), JSON.stringify({
      ...run, title: "Changed in another window", results: [{ ...run.results[0], status: "F" }],
    }));
    await expect(history.overview(1)).resolves.toMatchObject({ recent: [{ title: "Changed in another window" }],
      totals: { executed: 1, failures: 1 } });
    expect(fs.open).toHaveBeenCalledTimes(2);
  } finally {
    await history.dispose();
    await fs.rm(root, { recursive: true, force: true });
  }
});

it("hides prior totals while a saved report is unreadable and restores them after repair", async () => {
  const { history, run, directory, root } = await workspace();
  try {
    await history.record(run);
    const latest = { ...run, id: "00000000-0000-4000-8000-000000000002", startedAt: run.startedAt + 1,
      results: [{ ...run.results[0], status: "F" }] };
    const file = path.join(directory, latest.id + ".json");
    await fs.writeFile(file, "{truncated");
    await expect(history.overview(3)).resolves.toMatchObject({ recent: [{ id: run.id }], totals: undefined,
      notice: expect.stringContaining("could not be read") });
    await fs.writeFile(file, JSON.stringify(latest));
    await expect(history.overview(3)).resolves.toMatchObject({ totals: { executed: 1, failures: 1 }, notice: "" });
  } finally {
    await history.dispose();
    await fs.rm(root, { recursive: true, force: true });
  }
});

it("retires import and cleanup warnings independently of a missed local capture", async () => {
  const { history, run, root } = await workspace();
  try {
    await history.noteCaptureFailure("Local capture failed.");
    vi.mocked(fs.link).mockRejectedValueOnce(blocked);
    expect(await history.record(run)).toBe("rejected");
    vi.mocked(fs.readdir).mockRejectedValueOnce(blocked);
    await history.prune();
    expect(history.notice).toContain("clean up expired");
    await history.prune();
    expect(history.notice).not.toContain("clean up expired");
    expect(history.notice).toContain("imported report");
    expect(await history.record(run)).toBe("recorded");
    expect(history.notice).toBe("Local capture failed.");
    expect((await history.overview(3)).totals).toBeUndefined();
  } finally {
    await history.dispose();
    await fs.rm(root, { recursive: true, force: true });
  }
});

it("does not replace a different summary published after the import scanned the directory", async () => {
  const { history, run, directory, root, period } = await workspace();
  const existing = { ...run, importFingerprint: "a".repeat(64), title: "Earlier report" };
  const publish = fs.link;
  try {
    vi.mocked(fs.link).mockImplementationOnce(async (source, target) => {
      await fs.writeFile(target, JSON.stringify(existing), { flag: "wx" });
      await publish(source, target);
    });
    expect(await history.record(run)).toBe("rejected");
    expect(await history.report(period)).toEqual([existing]);
    expect(await fs.readdir(directory)).toEqual([`${run.id}.json`]);
  } finally {
    await history.dispose();
    await fs.rm(root, { recursive: true, force: true });
  }
});

it("keeps an imported run available when only the temporary link could not be removed", async () => {
  const { history, run, directory, root, period } = await workspace();
  try {
    vi.mocked(fs.rm).mockRejectedValueOnce(blocked);
    expect(await history.record(run)).toBe("recorded");
    expect(history.notice).toContain("could not remove a temporary file");
    expect(await history.report(period)).toEqual([run]);
    expect(await history.record(run)).toBe("duplicate");

    const temporary = (await fs.readdir(directory)).find((name) => name.endsWith(".tmp"))!;
    await fs.utimes(path.join(directory, temporary), 0, 0);
    const { unavailable } = await history.cleanupSnapshot();
    expect(unavailable.map((file) => file.name)).toEqual([temporary]);
    expect((await history.overview(3)).totals?.executed).toBe(1);
    await history.remove(unavailable);
    expect((await history.overview(3)).notice).toBe("");
    expect(await history.report(period)).toEqual([run]);
  } finally {
    await history.dispose();
    await fs.rm(root, { recursive: true, force: true });
  }
});

it("allows retry after an interrupted import and preserves a run when confirmed cleanup fails", async () => {
  const { history, run, root, period } = await workspace();
  try {
    vi.mocked(fs.link).mockRejectedValueOnce(blocked);
    vi.mocked(fs.rm).mockRejectedValueOnce(blocked);
    expect(await history.record(run)).toBe("rejected");
    expect(await history.catalog()).toEqual([]);
    expect(await history.record(run)).toBe("recorded");
    const { entries } = await history.cleanupSnapshot();
    vi.mocked(fs.rm).mockRejectedValueOnce(blocked);
    await expect(history.remove(entries.map(({ file }) => file))).rejects.toBe(blocked);
    expect(await history.report(period)).toEqual([run]);
  } finally {
    await history.dispose();
    await fs.rm(root, { recursive: true, force: true });
  }
});
