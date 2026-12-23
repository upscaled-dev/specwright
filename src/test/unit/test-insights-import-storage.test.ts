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
    await history.remove(unavailable);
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
