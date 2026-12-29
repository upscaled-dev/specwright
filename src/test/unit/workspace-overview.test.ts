import { describe, expect, it, vi } from "vitest";
import * as vscode from "vscode";
import { WorkspaceOverview } from "../../workspace-overview/workspace-overview";
import { JSDOM } from "jsdom";
import { locateDefectFailure } from "../../defects/defect-navigation";
import { DefectHistory, defectRunRows, type DefectRun } from "../../defects/defect-history";
import { summarizeInsightRun } from "../../webview/test-insights-model";
import type { InsightReportRun } from "../../webview/test-insights-protocol";
import { PlaywrightBddTestProvider } from "../../test-providers/playwright-bdd-test-provider";

const completeRun: InsightReportRun = {
  id: "00000000-0000-4000-8000-000000000001",
  title: "Chromium checkout",
  startedAt: Date.UTC(2026, 11, 24, 10, 30),
  elapsedMs: 2_500,
  state: "complete",
  count: 6,
  results: ["P", "P", "P", "P", "F", "S"].map((status, index) => ({
    id: String(index), name: `Checkout ${index}`, source: "checkout.feature", context: "Chromium",
    project: "Chromium", environment: "Local", status: status as "P" | "F" | "S", durationMs: 100, attempts: 1,
  })),
};

const failure: DefectRun = {
  id: "failure-run", name: "Checkout", createdAt: 1, count: 1, omitted: 0, pinned: false, status: "failed",
  failures: [{ id: "failure-1", name: "Card is declined <again>", attempt: 1, outcome: "failed", error: "declined", source: "checkout.feature",
    sourceLine: 24, steps: [], evidence: [] }],
};

function panel(): { webview: { html: string; options: { enableCommandUris: readonly string[]; localResourceRoots: readonly unknown[] } } } {
  return (vscode.window as unknown as { __webviewPanels: unknown[] }).__webviewPanels.at(-1) as ReturnType<typeof panel>;
}

function viewStatePanel(): { __setViewState(active: boolean, visible?: boolean): void } {
  return panel() as unknown as ReturnType<typeof viewStatePanel>;
}

describe("WorkspaceOverview", () => {
  it("derives feature, scenario, and example counts from one warm discovery snapshot", async () => {
    const ensure = vi.fn().mockResolvedValue(true);
    const provider = Object.assign(Object.create(PlaywrightBddTestProvider.prototype), {
      discoveryLifecycle: { ensure },
      discoveryWarnings: { message: undefined },
      scenarioByTestId: new Map([
        ["plain", { name: "Plain", filePath: "/ws/a.feature", isScenarioOutline: false }],
        ["row-1", { name: "Row one", filePath: "/ws/a.feature", lineNumber: 12, isScenarioOutline: true, outlineLineNumber: 8, examplesBlockLineNumber: 12 }],
        ["row-2", { name: "Row two", filePath: "/ws/a.feature", lineNumber: 13, isScenarioOutline: true, outlineLineNumber: 8, examplesBlockLineNumber: 12 }],
        ["outline", { name: "Other", filePath: "/ws/b.feature", isScenarioOutline: true, outlineLineNumber: 3 }],
      ]),
    }) as PlaywrightBddTestProvider;

    await expect(provider.overviewSnapshot()).resolves.toEqual({ features: 2, scenarios: 3, examples: 2 });
    expect(ensure).toHaveBeenCalledOnce();
    ensure.mockResolvedValueOnce(false);
    await expect(provider.overviewSnapshot()).rejects.toThrow("Local discovery is unavailable.");
  });

  it("renders populated local discovery through to clickable local evidence without treating skipped work as passing", async () => {
    const insightsChanged = new vscode.EventEmitter<void>();
    const defectsChanged = new vscode.EventEmitter<"recorded" | "changed">();
    const overview = new WorkspaceOverview(
      { onDidChangeDiscovery: new vscode.EventEmitter<void>().event, overviewSnapshot: vi.fn().mockResolvedValue({ features: 3, scenarios: 7, examples: 32 }) },
      { onDidChangeStepHealth: new vscode.EventEmitter<void>().event, cachedStepUsageSummary: async () => ({ definitions: 12, unmatched: 2 }), stepsPanelActive: true },
      { overview: vi.fn().mockResolvedValue({ recent: [completeRun], totals: summarizeInsightRun(completeRun), notice: "" }), onDidChange: insightsChanged.event },
      { list: () => [failure], onDidChange: defectsChanged.event },
    );

    try {
      overview.open();
      await vi.waitFor(() => expect(panel().webview.html).toContain("Workspace overview"));
      const html = panel().webview.html;
      expect(html).toContain(">3</strong>Features with scenarios");
      expect(html).toContain(">7</strong>Scenarios");
      expect(html).toContain(">32</strong>Examples");
      expect(html).toContain("12 step definitions");
      expect(html).toContain("2 unmatched steps");
      expect(html).toContain("Pass rate: 80.0%");
      expect(html).toContain("4 passed");
      expect(html).toContain("1 failed");
      expect(html).toContain("1 excluded");
      expect(html).toContain("Chromium checkout");
      expect(html).toContain("2.5 s");
      expect(html).toContain("Card is declined &lt;again&gt;");
      expect(html).toContain("Latest recorded failure");
      const links = Array.from(JSDOM.fragment(html).querySelectorAll("a"), (link) => {
        const uri = new URL(link.href);
        expect(uri.protocol).toBe("command:");
        expect(panel().webview.options.enableCommandUris).toContain(uri.pathname);
        return [link.textContent, uri.pathname, uri.search ? JSON.parse(decodeURIComponent(uri.search.slice(1))) : []];
      });
      expect(links).toEqual([
        ["Refresh", "playwrightBddRunner.openWorkspaceOverview", []],
        ["Open Testing", "playwrightBddRunner.openTesting", []],
        ["3Features with scenarios", "playwrightBddRunner.openTesting", []],
        ["7Scenarios", "playwrightBddRunner.openTesting", []],
        ["32Examples", "playwrightBddRunner.openTesting", []],
        ["Browse Steps", "playwrightBddRunner.openSteps", []],
        ["Diagnose workspace", "playwrightBddRunner.diagnoseWorkspace", []],
        ["Open Test Insights", "playwrightBddRunner.openTestInsights", []],
        ["Story Explorer", "playwrightBddRunner.openStoryExplorer", []],
        ["Coverage", "playwrightBddRunner.openCoverage", []],
        ["Card is declined <again>", "playwrightBddRunner.showDefects", [{ runId: "failure-run", failureId: "failure-1" }]],
        ["Open Defects", "playwrightBddRunner.showDefects", []],
      ]);
      expect(panel().webview.options.localResourceRoots).toEqual([]);
    } finally {
      overview.dispose();
      insightsChanged.dispose();
      defectsChanged.dispose();
    }
  });

  it("opens the saved failure beside malformed records without discarding them on edit", async () => {
    const stored = { runs: [null, { ...failure, failures: [null] }, failure] };
    const update = vi.fn().mockResolvedValue(undefined);
    const history = new DefectHistory({ get: vi.fn().mockReturnValue(stored), update }, { parseFeatureContent: vi.fn() });
    const overview = new WorkspaceOverview(
      { onDidChangeDiscovery: new vscode.EventEmitter<void>().event,
        overviewSnapshot: async () => ({ features: 1, scenarios: 1, examples: 5 }) },
      { onDidChangeStepHealth: new vscode.EventEmitter<void>().event,
        cachedStepUsageSummary: async () => undefined, stepsPanelActive: false },
      { overview: vi.fn().mockResolvedValue({ recent: [], notice: "" }), onDidChange: new vscode.EventEmitter<void>().event },
      history);
    try {
      overview.open();
      await vi.waitFor(() => expect(panel().webview.html).toContain("failure-run"));
      const link = JSDOM.fragment(panel().webview.html).querySelector<HTMLAnchorElement>(".overview-link")!;
      const [target] = JSON.parse(decodeURIComponent(new URL(link.href).search.slice(1)));
      expect(locateDefectFailure(history.list(), target)).toEqual({ runId: failure.id, failureId: failure.failures[0]!.id });
      expect(defectRunRows(history.list())[0]?.failures[0]?.name).toBe("Card is declined <again>");
      expect(update).not.toHaveBeenCalled();
      await history.pin(failure.id);
      expect(update.mock.calls[0]?.[1].runs).toEqual([{ ...failure, pinned: true }, null, stored.runs[1]]);
      await history.remove([failure.id]);
      await vi.waitFor(() => expect(panel().webview.html).toContain("Local failure evidence is unavailable"));
    } finally {
      overview.dispose();
      history.dispose();
    }
  });

  it("renders primary data through a pending index and isolates malformed saved failures", async () => {
    const health = new vscode.EventEmitter<void>();
    const discovery = new vscode.EventEmitter<void>();
    let release!: (value: { definitions: number; unmatched: number }) => void;
    const pending = new Promise<{ definitions: number; unmatched: number }>((resolve) => {release = resolve;});
    const registry = { onDidChangeStepHealth: health.event, stepsPanelActive: true,
      cachedStepUsageSummary: vi.fn().mockReturnValueOnce(pending).mockResolvedValue({ definitions: 2, unmatched: 1 }) };
    const snapshot = vi.fn().mockResolvedValueOnce({ features: 1, scenarios: 1, examples: 32, warning: "Skipped <bad>.feature" })
      .mockResolvedValue({ features: 2, scenarios: 2, examples: 32 });
    const history = vi.fn().mockResolvedValue({ recent: [completeRun], totals: summarizeInsightRun(completeRun), notice: "" });
    const changed = new vscode.EventEmitter<"recorded" | "changed">();
    const list = vi.fn().mockReturnValue([{ status: "failed" }]);
    const overview = new WorkspaceOverview(
      { onDidChangeDiscovery: discovery.event, overviewSnapshot: snapshot }, registry,
      { overview: history, onDidChange: new vscode.EventEmitter<void>().event }, { list, onDidChange: changed.event });
    try {
      overview.open();
      await vi.waitFor(() => expect(panel().webview.html).toContain("Pass rate: 80.0%"));
      expect(panel().webview.html).toContain(">32</strong>Examples");
      expect(panel().webview.html).toContain("Skipped &lt;bad&gt;.feature");
      expect(panel().webview.html).toContain("Loading…");
      expect(panel().webview.html).toContain("Local failure evidence is unavailable");
      expect(panel().webview.html).toContain("Browse Steps");
      registry.stepsPanelActive = false;
      for (let i = 0; i < 20; i++) {
        discovery.fire();
        health.fire();
      }
      await vi.waitFor(() => expect(panel().webview.html).toContain("1 unmatched step"));
      expect(panel().webview.html).toContain(">2</strong>Scenarios");
      expect(panel().webview.html).not.toContain("Browse Steps");
      expect(panel().webview.html).not.toContain("Skipped");
      expect(snapshot).toHaveBeenCalledTimes(2);
      expect(snapshot).toHaveBeenLastCalledWith("presentation");
      expect(registry.cachedStepUsageSummary).toHaveBeenCalledTimes(2);
      release({ definitions: 99, unmatched: 99 });
      list.mockReturnValue([{ ...failure, failures: [] }, { ...failure, failures: [{ ...failure.failures[0], sourceLine: -5 }] }]);
      changed.fire("changed");
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(panel().webview.html).toContain("Local failure evidence is unavailable");
      expect(panel().webview.html).toContain("1 unmatched step");
      expect(history).toHaveBeenCalledOnce();
    } finally {overview.dispose();}
  });

  it("coalesces focus and refresh bursts, discards stale history and hides a missed capture's prior rate", async () => {
    const changed = new vscode.EventEmitter<void>();
    let release!: () => void;
    const pending = new Promise<void>((resolve) => {release = resolve;});
    const saved = { recent: [completeRun], totals: summarizeInsightRun(completeRun), notice: "" };
    const read = vi.fn().mockReturnValueOnce(pending.then(() => saved))
      .mockResolvedValueOnce({ ...saved, totals: undefined, notice: "Capture limit exceeded." }).mockResolvedValue(saved);
    const overview = new WorkspaceOverview(
      { onDidChangeDiscovery: new vscode.EventEmitter<void>().event,
        overviewSnapshot: async () => ({ features: 1, scenarios: 1, examples: 5 }) },
      { onDidChangeStepHealth: new vscode.EventEmitter<void>().event,
        cachedStepUsageSummary: async () => undefined, stepsPanelActive: false },
      { overview: read, onDidChange: changed.event },
      { list: () => [], onDidChange: new vscode.EventEmitter<"recorded" | "changed">().event });
    try {
      overview.open();
      await vi.waitFor(() => expect(panel().webview.html).toContain(">5</strong>Examples"));
      for (let i = 0; i < 10; i++) {overview.open();}
      expect(read).toHaveBeenCalledOnce();
      changed.fire();
      changed.fire();
      release();
      await vi.waitFor(() => expect(panel().webview.html).toContain("Capture limit exceeded."));
      expect(panel().webview.html).toContain("Previously saved runs");
      expect(panel().webview.html).toContain("Chromium checkout");
      expect(panel().webview.html).not.toContain("80.0%");
      for (let i = 0; i < 10; i++) {viewStatePanel().__setViewState(i % 2 === 0, true);}
      expect(read).toHaveBeenCalledTimes(2);
      changed.fire();
      await vi.waitFor(() => expect(panel().webview.html).toContain("Pass rate: 80.0%"));
      expect(panel().webview.html).not.toContain("Capture limit exceeded.");
      expect(read).toHaveBeenCalledTimes(3);
    } finally {overview.dispose();}
  });

  it("coalesces explicit refreshes during a stale directory read and loads the external replacement", async () => {
    let finish!: () => void;
    const pending = new Promise<void>((resolve) => {finish = resolve;});
    const saved = { recent: [completeRun], totals: summarizeInsightRun(completeRun), notice: "" };
    const read = vi.fn().mockReturnValueOnce(pending.then(() => saved))
      .mockResolvedValue({ ...saved, totals: undefined, notice: "One report could not be read." });
    const overview = new WorkspaceOverview(
      { onDidChangeDiscovery: new vscode.EventEmitter<void>().event,
        overviewSnapshot: async () => ({ features: 1, scenarios: 1, examples: 5 }) },
      { onDidChangeStepHealth: new vscode.EventEmitter<void>().event,
        cachedStepUsageSummary: async () => undefined, stepsPanelActive: false },
      { overview: read, onDidChange: new vscode.EventEmitter<void>().event },
      { list: () => [], onDidChange: new vscode.EventEmitter<"recorded" | "changed">().event });
    try {
      overview.open();
      for (let i = 0; i < 10; i++) {overview.open();}
      expect(read).toHaveBeenCalledOnce();
      finish();
      await vi.waitFor(() => expect(panel().webview.html).toContain("One report could not be read."));
      expect(panel().webview.html).not.toContain("80.0%");
      expect(read).toHaveBeenCalledTimes(2);
    } finally {overview.dispose();}
  });

  it("drops queued changes and late history from a closed editor", async () => {
    const discovery = new vscode.EventEmitter<void>();
    const changed = new vscode.EventEmitter<void>();
    let release!: () => void;
    const pending = new Promise<void>((resolve) => {release = resolve;});
    const read = vi.fn().mockReturnValueOnce(pending.then(() => ({
      recent: [completeRun], totals: summarizeInsightRun(completeRun), notice: "",
    }))).mockResolvedValue({ recent: [], totals: undefined, notice: "New workspace history" });
    const snapshot = vi.fn().mockResolvedValue({ features: 1, scenarios: 1, examples: 5 });
    const overview = new WorkspaceOverview(
      { onDidChangeDiscovery: discovery.event, overviewSnapshot: snapshot },
      { onDidChangeStepHealth: new vscode.EventEmitter<void>().event,
        cachedStepUsageSummary: async () => undefined, stepsPanelActive: true },
      { overview: read, onDidChange: changed.event },
      { list: () => [], onDidChange: new vscode.EventEmitter<"recorded" | "changed">().event });
    try {
      overview.open();
      const closed = panel() as unknown as vscode.WebviewPanel;
      discovery.fire();
      viewStatePanel().__setViewState(false, false);
      closed.dispose();
      overview.open();
      release();
      await vi.waitFor(() => expect(panel().webview.html).toContain("New workspace history"));
      expect(panel().webview.html).not.toContain("80.0%");
      expect(closed.webview.html).toEqual("");
      expect(snapshot).toHaveBeenCalledTimes(2);
      expect(read).toHaveBeenCalledTimes(2);
      changed.fire();
      overview.dispose();
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(read).toHaveBeenCalledTimes(3);
    } finally {overview.dispose();}
  });

  it("keeps unavailable discovery distinct from zero and rejects a stale refresh", async () => {
    let resolveFirst!: (value: { features: number; scenarios: number; examples: number }) => void;
    const first = new Promise<{ features: number; scenarios: number; examples: number }>((resolve) => {resolveFirst = resolve;});
    const insightsChanged = new vscode.EventEmitter<void>();
    const defectsChanged = new vscode.EventEmitter<"recorded" | "changed">();
    const list = vi.fn().mockReturnValue([]);
    const overview = new WorkspaceOverview(
      { onDidChangeDiscovery: new vscode.EventEmitter<void>().event, overviewSnapshot: vi.fn().mockReturnValueOnce(first).mockRejectedValueOnce(new Error("provider unavailable")) },
      { onDidChangeStepHealth: new vscode.EventEmitter<void>().event, cachedStepUsageSummary: async () => undefined, stepsPanelActive: true },
      { overview: vi.fn().mockRejectedValue(new Error("history unavailable")), onDidChange: insightsChanged.event },
      { list, onDidChange: defectsChanged.event },
    );

    try {
      overview.open();
      overview.open();
      await vi.waitFor(() => expect(panel().webview.html).toContain("Discovery could not be completed"));
      expect(panel().webview.html).toContain("Test Insights history is unavailable.");
      resolveFirst({ features: 99, scenarios: 99, examples: 99 });
      list.mockReturnValue([failure]);
      defectsChanged.fire("recorded");
      await vi.waitFor(() => expect(panel().webview.html).toContain("failure-run"));
      expect(panel().webview.html).toContain("Unavailable");
      expect(panel().webview.html).not.toContain(">99</strong>");
    } finally {
      overview.dispose();
      insightsChanged.dispose();
      defectsChanged.dispose();
    }
  });

  it("clears stale failure links on removal, and recovers from a rendering error", async () => {
    const changed = new vscode.EventEmitter<"recorded" | "changed">();
    const insights = new vscode.EventEmitter<void>();
    const list = vi.fn().mockImplementationOnce(() => {throw new Error("Bad <entry>");}).mockReturnValue([failure]);
    const run = { ...completeRun, elapsedMs: 325 };
    const overview = new WorkspaceOverview(
      { onDidChangeDiscovery: new vscode.EventEmitter<void>().event, overviewSnapshot: async () => ({ features: 1, scenarios: 1, examples: 5 }) },
      { onDidChangeStepHealth: new vscode.EventEmitter<void>().event, cachedStepUsageSummary: vi.fn().mockRejectedValue(new Error("Index not ready")), stepsPanelActive: true },
      { overview: async () => ({ recent: [run], totals: summarizeInsightRun(run), notice: "Some history is unavailable." }), onDidChange: insights.event },
      { list, onDidChange: changed.event },
    );
    try {
      overview.open();
      await vi.waitFor(() => expect(panel().webview.html).toContain("Local failure evidence is unavailable."));
      expect(panel().webview.html).toContain("Refresh");
      expect(panel().webview.html).toContain("Pass rate: 80.0%");
      expect(panel().webview.html).toContain(">5</strong>Examples");
      overview.open();
      await vi.waitFor(() => expect(panel().webview.html).toContain("failure-run"));
      expect(panel().webview.html).toContain("325 ms");
      expect(panel().webview.html).toContain("Some history is unavailable.");
      expect(panel().webview.html).toContain("Step health is unavailable");
      list.mockReturnValue([]);
      changed.fire("changed");
      await vi.waitFor(() => expect(panel().webview.html).toContain("No recorded local failure"));
      expect(panel().webview.html).not.toContain("failure-run");
      expect(panel().webview.html).toContain("Pass rate: 80.0%");
    } finally {
      overview.dispose();
      changed.dispose();
      insights.dispose();
    }
  });

  it("keeps cancelled, partial, missing, and all-skipped runs out of pass-rate claims", async () => {
    const insightsChanged = new vscode.EventEmitter<void>();
    const defectsChanged = new vscode.EventEmitter<"recorded" | "changed">();
    let latest: InsightReportRun | undefined;
    const overview = new WorkspaceOverview(
      { onDidChangeDiscovery: new vscode.EventEmitter<void>().event, overviewSnapshot: vi.fn().mockResolvedValue({ features: 0, scenarios: 0, examples: 0 }) },
      { onDidChangeStepHealth: new vscode.EventEmitter<void>().event, cachedStepUsageSummary: async () => undefined, stepsPanelActive: false },
      { overview: vi.fn().mockImplementation(async () => ({ recent: latest ? [latest] : [], totals: latest && summarizeInsightRun(latest), notice: "" })), onDidChange: insightsChanged.event },
      { list: () => [], onDidChange: defectsChanged.event },
    );
    const setRun = async (
      state: InsightReportRun["state"],
      statuses: readonly InsightReportRun["results"][number]["status"][] = []
    ): Promise<string> => {
      latest = { ...completeRun, state, results: statuses.map((status, index) => ({
        ...completeRun.results[0]!, id: String(index), status,
      })), count: statuses.length };
      insightsChanged.fire();
      const marker = statuses.length ? `${statuses.length.toLocaleString()} results`
        : state === "missing" ? "Results unavailable" : state[0]!.toUpperCase() + state.slice(1);
      await vi.waitFor(() => expect(panel().webview.html).toContain(marker));
      return panel().webview.html;
    };

    try {
      overview.open();
      await vi.waitFor(() => expect(panel().webview.html).toContain("Pass rate unknown"));
      expect(panel().webview.html).toContain("Start collecting local evidence");
      const nearPerfect = await setRun("complete", [...Array(9_999).fill("P"), "F"]);
      expect(nearPerfect).toContain("Pass rate: &gt;99.9%");
      expect(nearPerfect).not.toContain("Pass rate: 100.0%");
      expect(await setRun("complete", ["S", "S"])).toContain("no passed or failed results");
      expect(await setRun("partial")).toContain("Partial · Pass rate unavailable");
      expect(await setRun("cancelled")).toContain("Cancelled · Pass rate unavailable");
      expect(await setRun("missing")).toContain("Results unavailable · Pass rate unavailable");
      expect(panel().webview.html).not.toContain("Browse Steps");
    } finally {
      overview.dispose();
      insightsChanged.dispose();
      defectsChanged.dispose();
    }
  });

  it("refreshes after becoming visible, ignores draft-only defect changes, and labels imported history", async () => {
    const insightsChanged = new vscode.EventEmitter<void>();
    const defectsChanged = new vscode.EventEmitter<"recorded" | "changed">();
    const snapshot = vi.fn().mockResolvedValue({ features: 0, scenarios: 0, examples: 0 });
    const list = vi.fn().mockReturnValue([]);
    const imported = { ...completeRun, origin: "imported" as const, count: 1, results: completeRun.results.slice(0, 1), elapsedMs: 60_000 };
    const overview = new WorkspaceOverview(
      { onDidChangeDiscovery: new vscode.EventEmitter<void>().event, overviewSnapshot: snapshot },
      { onDidChangeStepHealth: new vscode.EventEmitter<void>().event, cachedStepUsageSummary: async () => undefined, stepsPanelActive: false },
      { overview: async () => ({ recent: [imported], totals: summarizeInsightRun(imported), notice: "" }), onDidChange: insightsChanged.event },
      { list, onDidChange: defectsChanged.event },
    );

    try {
      overview.open();
      await vi.waitFor(() => expect(panel().webview.html).toContain("Imported · Complete"));
      expect(panel().webview.html).toContain("1 result");
      expect(panel().webview.html).toContain("1.0 min");
      expect(panel().webview.html).not.toContain("Start collecting local evidence");
      expect(panel().webview.html).toContain("0 excluded");
      expect(panel().webview.html).toContain("Imported · " + new Intl.DateTimeFormat(undefined,
        { dateStyle: "medium", timeStyle: "short" }).format(imported.startedAt));
      const html = panel().webview.html;
      defectsChanged.fire("changed");
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(panel().webview.html).toEqual(html);
      expect(snapshot).toHaveBeenCalledOnce();
      viewStatePanel().__setViewState(false, false);
      insightsChanged.fire();
      await Promise.resolve();
      expect(snapshot).toHaveBeenCalledOnce();
      defectsChanged.fire("changed");
      await Promise.resolve();
      expect(snapshot).toHaveBeenCalledOnce();
      viewStatePanel().__setViewState(true);
      await vi.waitFor(() => expect(snapshot).toHaveBeenCalledTimes(2));
      list.mockReturnValue([failure]);
      defectsChanged.fire("recorded");
      await vi.waitFor(() => expect(panel().webview.html).toContain("failure-run"));
      expect(snapshot).toHaveBeenCalledTimes(2);
    } finally {
      overview.dispose();
      insightsChanged.dispose();
      defectsChanged.dispose();
    }
  });
});
