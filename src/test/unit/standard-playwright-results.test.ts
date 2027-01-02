import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Memento } from "vscode";
import type { ProofCase } from "../../core/standard-playwright/evidence";
import type { ProofResult } from "../../core/standard-playwright/result";
import { DefectHistory, type DefectRun } from "../../defects/defect-history";
import { FeatureParser } from "../../parsers/feature-parser";
import { attachKnownBugs } from "../../test-insights/capture";
import { TestInsightsHistory } from "../../test-insights/history";
import { StandardPlaywrightResults } from "../../test-providers/standard-playwright-results";
import { sourceTextFingerprint } from "../../traceability/file-version";
import { Logger } from "../../utils/logger";
import { utcDay, type InsightReportRun } from "../../webview/test-insights-protocol";

vi.mock("node:fs/promises", async (importOriginal) => ({ ...await importOriginal<typeof import("node:fs/promises")>() }));

describe("Playwright failure selection after history changes", () => {
  let directory: string;
  let history: DefectHistory;
  let insights: TestInsightsHistory;
  let results: StandardPlaywrightResults;
  let startedAt: number;
  const entries = new Map<string, unknown>();
  const logger = Logger.create();
  const parser = FeatureParser.create(logger);
  const update = vi.fn(async (key: string, value: unknown) => {entries.set(key, structuredClone(value));});
  const state = { get: (key: string) => entries.get(key), update } as Pick<Memento, "get" | "update">;

  function openStores(): void {
    history = new DefectHistory(state, parser);
    insights = new TestInsightsHistory(directory, () => 0, vi.fn());
    results = new StandardPlaywrightResults(history, {
      record: async (run) => {await insights.record(run);},
      latestPlaywrightFailure: (id) => insights.latestPlaywrightFailure(id),
    }, () => "Development", logger);
  }

  async function reopenStores(): Promise<void> {
    history.dispose();
    await insights.dispose();
    openStores();
  }

  beforeEach(async () => {
    entries.clear();
    update.mockClear();
    startedAt = Date.now();
    directory = await fs.mkdtemp(path.join(os.tmpdir(), "specwright-playwright-results-"));
    openStores();
  });

  afterEach(async () => {
    history.dispose();
    await insights.dispose();
    await fs.rm(directory, { recursive: true, force: true });
  });

  function selectedRun(title: string) {
    const file = path.join(directory, "payments.spec.ts");
    const selected: ProofCase = { id: "working", file, project: "desktop", repeat: 0, line: 4, column: 9, titlePath: [title] };
    const inventory = { configFile: path.join(directory, "playwright.config.ts"), specFile: file,
      specDigest: "", configDigest: "", cases: [selected] };
    return { workspace: directory, inventory, selected };
  }

  async function record(run: ReturnType<typeof selectedRun>, status: "passed" | "failed" | "timedOut"): Promise<void> {
    const attempt = { retry: 0, worker: 0, parallel: 0, status };
    const proof = { selected: run.selected, attempts: [attempt] };
    const result: ProofResult = status === "passed" ? { ...proof, status } : { ...proof, status: "failed", error: "Bank transfer failed." };
    await results.record(run, result, sourceTextFingerprint("example"), { startedAt: startedAt++, elapsedMs: 10 });
  }

  it.each(["failed", "timedOut"] as const)("attaches a linked issue only to the sole matching %s case", async status => {
    const day = utcDay(startedAt);
    await record(selectedRun("Bank"), status);
    const [run] = await insights.report({ from: day, through: day });
    const [defect] = history.list();
    if (!run || !defect) {throw new Error("Expected a saved Playwright run and its failure.");}
    const linked = { ...defect.failures[0]!, report: { kind: "linked" as const, site: "checkout.atlassian.net", key: "SHOP-42" } };
    const saved = { ...defect, failures: [linked] };
    const bug = (report: InsightReportRun, savedRun: DefectRun) =>
      attachKnownBugs([report], [savedRun])[0]?.results[0]?.bug;
    expect(bug(run, saved)).toBe("SHOP-42");
    expect(bug(run, { ...saved, playwrightCaseId: "another case" })).toBeUndefined();
    expect(bug(run, { ...saved, failures: [linked, linked] })).toBeUndefined();
    expect(bug({ ...run, results: [...run.results, ...run.results] }, saved)).toBeUndefined();
    expect(bug({ ...run, results: [{ ...run.results[0]!, status: "P" }] }, saved)).toBeUndefined();
    const { runner: _runner, ...legacy } = run;
    expect(bug(legacy, saved)).toBeUndefined();
  });

  async function saveUnrelatedRuns(protect: boolean): Promise<void> {
    for (let index = 0; index < 29; index++) {
      const id = `unrelated-${index}`;
      const run: DefectRun = {
        id, name: "Unrelated run", createdAt: startedAt++, count: 1, omitted: 0, pinned: false,
        status: protect ? "failed" : "passed",
        failures: protect ? [{
          id, name: "Unrelated failure", error: "Check Jira", outcome: "failed", attempt: 1, source: "",
          steps: [], evidence: [], report: { kind: "creating", site: "example.atlassian.net" },
        }] : [],
      };
      await history.record(run);
    }
  }

  it.each(["retention evicts the later pass", "history is full at the time of the later pass"])(
    "keeps the old draft browsable when %s", async (scenario) => {
      const bank = selectedRun("Bank");
      await record(bank, "failed");
      const target = (await results.failure(bank))!;
      await history.pin(target.runId);
      await history.editFields([{ ...target, field: "description", value: "Saved bank draft" }]);

      const full = scenario.startsWith("history");
      if (full) {await saveUnrelatedRuns(true);}
      await record(bank, "passed");
      const latestId = (await insights.catalog()).at(-1)?.id;
      expect(latestId).toBeDefined();
      expect(latestId).not.toBe(target.runId);
      if (!full) {
        expect(history.list().some(({ id }) => id === latestId)).toBe(true);
        await saveUnrelatedRuns(false);
      }
      expect(history.list().some(({ id }) => id === latestId)).toBe(false);
      const { entries: saved } = await insights.cleanupSnapshot();
      await insights.remove([saved.find(({ summary }) => summary.id === latestId)!.file]);
      await reopenStores();

      expect(history.list().find(({ id }) => id === target.runId)).toMatchObject({
        pinned: true, playwrightSuperseded: true, failures: [{ draft: { description: "Saved bank draft" } }],
      });
      expect(await results.failure(bank)).toBeUndefined();
    },
  );

  it("withholds an older failure when the newer result was saved only in Test Insights", async () => {
    const bank = selectedRun("Bank");
    const card = selectedRun("Card");
    await record(bank, "failed");
    await record(card, "failed");
    const bankTarget = (await results.failure(bank))!;
    const cardTarget = (await results.failure(card))!;
    update.mockRejectedValueOnce(new Error("Defects storage unavailable"));
    await record(bank, "passed");

    expect(await results.failure(bank)).toBeUndefined();
    expect(await results.failure(card)).toEqual(cardTarget);
    await reopenStores();

    expect(history.list().find(({ id }) => id === bankTarget.runId)?.playwrightSuperseded).toBe(false);
    expect(await results.failure(bank)).toBeUndefined();
    expect(await results.failure(card)).toEqual(cardTarget);
  });

  it.each([
    { actual: "failed", state: "partial", status: "F" },
    { actual: "failed", state: "complete", status: "P" },
    { actual: "failed", state: "complete", status: "T" },
    { actual: "timedOut", state: "complete", status: "F" },
  ] as const)("withholds a saved $actual when its latest Insights report becomes $state/$status", async ({ actual, state, status }) => {
    const bank = selectedRun("Bank");
    await record(bank, "failed");
    const earlier = await results.failure(bank);
    expect(earlier).toBeDefined();
    await record(bank, actual);
    const latest = (await results.failure(bank))!;
    expect(latest).toBeDefined();
    expect(latest).not.toEqual(earlier);

    const file = path.join(directory, `${latest.runId}.json`);
    const run = JSON.parse(await fs.readFile(file, "utf8")) as InsightReportRun;
    await fs.writeFile(file, JSON.stringify({ ...run, state, results: [{ ...run.results[0], status }] }));

    expect((await insights.catalog()).at(-1)).toMatchObject({ id: latest.runId, state });
    expect(history.list().map(({ id }) => id)).toEqual([latest.runId, earlier?.runId]);
    expect(await results.failure(bank)).toBeUndefined();
  });

  it.each(["status", "startedAt"] as const)("withholds a failure when the latest report changes %s without changing its fingerprint", async (field) => {
    const bank = selectedRun("Bank");
    startedAt = Date.UTC(2026, 0, 2);
    await record(bank, "failed");
    const earlier = await results.failure(bank);
    await record(bank, "timedOut");
    const latest = (await results.failure(bank))!;
    expect(latest).toBeDefined();
    expect(latest).not.toEqual(earlier);

    const file = path.join(directory, `${latest.runId}.json`);
    const run = JSON.parse(await fs.readFile(file, "utf8")) as InsightReportRun;
    const changed = JSON.stringify(field === "startedAt" ? { ...run, startedAt: run.startedAt - 2 }
      : { ...run, results: [{ ...run.results[0], status: "F" }] });
    const lstat = fs.lstat;
    const metadata = await lstat(file);
    expect(Buffer.byteLength(changed)).toBe(metadata.size);
    const frozen = vi.spyOn(fs, "lstat").mockImplementation(async (...args) => args[0] === file ? metadata : lstat(...args));
    try {
      await fs.writeFile(file, changed);
      expect(await results.failure(bank)).toBeUndefined();
    } finally {
      frozen.mockRestore();
    }
  });

  it("withholds a failure when Defects no longer marks its run failed", async () => {
    const bank = selectedRun("Bank");
    await record(bank, "failed");
    const target = await results.failure(bank);
    expect(target).toBeDefined();

    const [run] = history.list();
    entries.set("specwright.defects.v1", { runs: [{ ...run, status: "partial" }] });
    await reopenStores();

    expect(history.list()[0]).toMatchObject({ id: target?.runId, status: "partial", failures: [{ outcome: "failed" }] });
    expect(await results.failure(bank)).toBeUndefined();
  });

  it.each([
    ["contains the earlier failure instead", (_latest, earlier) => ({ failures: earlier.failures })],
    ["starts with an extra older failure", (latest, earlier) => ({ failures: [...earlier.failures, ...latest.failures] })],
    ["ends with an extra older failure", (latest, earlier) => ({ failures: [...latest.failures, ...earlier.failures] })],
    ["counts more than one result", () => ({ count: 2 })],
    ["omits a failure", () => ({ omitted: 1 })],
  ] satisfies [string, (latest: DefectRun, earlier: DefectRun) => Partial<DefectRun>][])(
    "withholds the Testing target when the latest Defects run %s", async (_name, edit) => {
      const bank = selectedRun("Bank");
      await record(bank, "failed");
      const earlierTarget = (await results.failure(bank))!;
      await history.editFields([{ ...earlierTarget, field: "description", value: "Earlier bank draft" }]);
      await record(bank, "failed");
      const target = await results.failure(bank);
      const latest = history.list()[0]!;
      const earlier = history.list()[1]!;
      expect(target).toEqual({ runId: latest.id, failureId: latest.id });

      const changed = { ...latest, ...edit(latest, earlier) };
      entries.set("specwright.defects.v1", { runs: [changed, earlier] });
      await reopenStores();
      expect(history.list()[0]).toEqual(changed);
      expect(await results.failure(bank)).toBeUndefined();
      expect(history.list()[1]?.failures[0]?.draft?.description).toBe("Earlier bank draft");

      entries.set("specwright.defects.v1", { runs: [latest, earlier] });
      await reopenStores();
      expect(await results.failure(bank)).toEqual(target);
    },
  );

  it("rejects a saved Test Insights outcome that only coerces to Failed", async () => {
    const bank = selectedRun("Bank");
    await record(bank, "failed");
    await record(bank, "failed");
    const target = (await results.failure(bank))!;
    expect(target).toBeDefined();

    const filename = `${target.runId}.json`;
    const file = path.join(directory, filename);
    const original = await fs.readFile(file, "utf8");
    const run = JSON.parse(original) as InsightReportRun;
    await fs.writeFile(file, JSON.stringify({ ...run, results: [{ ...run.results[0], status: ["F"] }] }));

    expect(await results.failure(bank)).toBeUndefined();
    expect((await insights.cleanupSnapshot()).unavailable).toEqual([expect.objectContaining({ name: filename })]);

    await fs.writeFile(file, original);
    expect(await results.failure(bank)).toEqual(target);
  });

  it("opens the matching case after an unrelated Pin run is rejected", async () => {
    const bank = selectedRun("Bank");
    await record(bank, "failed");
    const target = await results.failure(bank);
    expect(target).toBeDefined();
    await saveUnrelatedRuns(false);
    const unrelated = history.list().slice(0, 9);
    for (const run of unrelated.slice(0, 8)) {await history.pin(run.id);}

    await expect(history.pin(unrelated[8]!.id)).rejects.toThrow("Defects can pin up to 8 runs.");
    expect(await results.failure(bank)).toEqual(target);
  });
});
