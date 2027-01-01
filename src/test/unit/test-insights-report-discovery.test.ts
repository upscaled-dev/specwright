import * as fs from "node:fs/promises";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import * as path from "node:path";
import * as vscode from "vscode";
import { JSDOM } from "jsdom";
import { afterEach, expect, it, vi } from "vitest";
import { ExtensionConfig } from "../../core/extension-config";
import { EXECUTION_LIMITS } from "../../core/execution-limits";
import { WorkspaceTrust } from "../../core/workspace-trust";
import { DefectHistory } from "../../defects/defect-history";
import { FeatureParser } from "../../parsers/feature-parser";
import { TestInsightsHistory } from "../../test-insights/history";
import { TestInsights } from "../../test-insights/panel";
import { ReportDiscovery } from "../../test-insights/report-discovery";
import { importReportFiles, REPORT_IMPORT_LIMIT } from "../../test-insights/report-import";
import { nodeEvidenceFs } from "../../traceability/evidence-resolution";
import { Logger } from "../../utils/logger";
import { MAX_ONE_SHOT_GLOBS } from "../../webview/glob-limits";
import { DAY_MS, INSIGHTS_RESULT_LIMIT, utcDay, type InsightsUpdate } from "../../webview/test-insights-protocol";
import { browserClientCode } from "./helpers/browser-client-bundle.mjs";

vi.mock("node:fs/promises", async original => ({ ...await original<typeof fs>() }));

const originalFolders = vscode.workspace.workspaceFolders;
const directories: string[] = [];

afterEach(async () => {
  Object.defineProperty(vscode.workspace, "workspaceFolders", { configurable: true, value: originalFolders });
  vi.restoreAllMocks();
  await Promise.all(directories.splice(0).map(directory => fs.rm(directory, { recursive: true, force: true })));
});

async function fixture(paths: () => readonly string[]) {
  const temp = await fs.mkdtemp(path.join(tmpdir(), "spw-report-discovery-"));
  directories.push(temp);
  const root = path.join(temp, "workspace");
  await fs.mkdir(root);
  const folder = { name: "test", uri: vscode.Uri.file(root), index: 0 };
  Object.defineProperty(vscode.workspace, "workspaceFolders", { configurable: true, value: [folder] });
  vi.spyOn(vscode.workspace, "getWorkspaceFolder").mockReturnValue(folder);
  vi.spyOn(vscode.workspace, "getConfiguration").mockReturnValue({ get: paths } as unknown as vscode.WorkspaceConfiguration);
  const messages = vi.fn();
  const history = new TestInsightsHistory(path.join(temp, "history"), () => 0, messages);
  return { temp, root, history, messages };
}

async function writeReport(file: string, title: string, startedAt = Date.now(), count = 1): Promise<vscode.Uri> {
  await fs.writeFile(file, JSON.stringify({
    config: { rootDir: "", projects: [] }, errors: [],
    stats: { startTime: new Date(startedAt).toISOString(), duration: 12, expected: count, unexpected: 0, flaky: 0, skipped: 0 },
    suites: [{ title: "checkout.spec.ts", specs: [{ title, file: "checkout.spec.ts", line: 3,
      tests: Array.from({ length: count }, () => ({ expectedStatus: "passed", results: [{ status: "passed", duration: 12 }] })) }]}],
  }));
  return vscode.Uri.file(file);
}

async function openInsights(temp: string, reports: vscode.Uri[]) {
  vi.spyOn(vscode.workspace, "findFiles").mockResolvedValue(reports);
  const bundle = await browserClientCode("test-insights");
  const uri = vscode.Uri.file(temp);
  let receive: ((message: unknown) => void) | undefined;
  let disposed: (() => void) | undefined;
  const posted: InsightsUpdate[] = [];
  const webview = {
    html: "", asWebviewUri: (resource: vscode.Uri) => resource,
    onDidReceiveMessage: (listener: (message: unknown) => void) => {receive = listener; return { dispose() {} };},
    postMessage: async (data: InsightsUpdate) => {
      posted.push(data);
      page.window.dispatchEvent(new page.window.MessageEvent("message", { data }));
      return true;
    },
  };
  vi.spyOn(vscode.window, "createWebviewPanel").mockReturnValue({
    webview, onDidDispose: (listener: () => void) => {disposed = listener; return { dispose() {} };},
    dispose: () => disposed?.(),
  } as unknown as vscode.WebviewPanel);
  const state: vscode.Memento = { keys: () => [], get: () => undefined, update: async () => {} };
  const logger = Logger.create();
  const defects = new DefectHistory(state, FeatureParser.create(logger));
  const insights = new TestInsights({ storageUri: uri, extensionUri: uri } as vscode.ExtensionContext,
    ExtensionConfig.create(undefined, false), defects, logger, () => "");
  insights.open();
  const page = new JSDOM(webview.html, { runScripts: "outside-only" });
  Object.defineProperty(page.window, "acquireVsCodeApi", {
    value: () => ({ postMessage: receive, getState: () => undefined, setState: () => undefined }),
  });
  page.window.eval(bundle);
  const element = <T extends HTMLElement = HTMLElement>(selector: string): T => page.window.document.querySelector<T>(selector)!;
  const set = (selector: string, value: string, event = "change"): void => {
    const input = element<HTMLInputElement>(selector);
    input.value = value;
    input.dispatchEvent(new page.window.Event(event));
  };
  return { posted, element, set, close: async () => {await insights.dispose(); defects.dispose(); page.window.close();} };
}

async function watchReport(uri: vscode.Uri): Promise<void> {
  const events = vscode as unknown as typeof import("../__mocks__/vscode");
  await events.__fireFileWatcher("create", uri);
}

const day = Date.parse(utcDay(Date.now()));

it("keeps possible earlier imports out of scan totals and only keeps a distinct report by explicit choice", async () => {
  const { temp, root, history } = await fixture(() => ["*.json"]);
  await history.dispose();
  const startedAt = Date.now() - 500;
  const storage = path.join(temp, "test-insights", "v1");
  const hash = (value: string) => createHash("sha256").update(value).digest("hex");
  const title = "Earlier checkout";
  const context = "checkout.spec.ts";
  const oldSuite = hash(`\0${context}`);
  const oldCase = hash(JSON.stringify([context, 3, oldSuite, title, "ci", "ci", ""]));
  const legacy = { startedAt, elapsedMs: 12, state: "complete", results: [{ id: hash(`${oldCase}\u00000`),
    name: title, source: `${context}:3`, context, project: "ci", environment: "", status: "P", durationMs: 12, attempts: 1 }] };
  const fingerprint = hash(JSON.stringify(legacy));
  const id = `${fingerprint.slice(0, 8)}-${fingerprint.slice(8, 12)}-${fingerprint.slice(12, 16)}-${fingerprint.slice(16, 20)}-${fingerprint.slice(20, 32)}`;
  const original = JSON.stringify({ ...legacy, id, title: "Playwright JSON report", origin: "imported", importFingerprint: fingerprint, count: 1 });
  await fs.mkdir(storage, { recursive: true });
  await fs.writeFile(path.join(storage, `${id}.json`), original);
  const report = (config: string, time: number) => ({ config: { rootDir: root, configFile: path.join(root, config),
    projects: [{ id: "ci", name: "ci", repeatEach: 1 }] }, errors: [],
    stats: { startTime: new Date(time).toISOString(), duration: 12, expected: 1, unexpected: 0, flaky: 0, skipped: 0 },
    suites: [{ title: context, specs: [{ title, file: context, line: 3, column: 1,
      tests: [{ projectId: "ci", projectName: "ci", expectedStatus: "passed", results: [{ status: "passed", duration: 12 }] }] }] }],
  });
  const files = await Promise.all([["us.config.ts", startedAt], ["ca.config.ts", startedAt], ["us.config.ts", startedAt + 20]]
    .map(async ([config, time], index) => {
      const file = path.join(root, `${index}.json`);
      await fs.writeFile(file, JSON.stringify(report(String(config), Number(time))));
      return vscode.Uri.file(file);
    }));
  const [same, collision, changed] = files as [vscode.Uri, vscode.Uri, vscode.Uri];
  const choose = vi.spyOn(vscode.window, "showOpenDialog");
  const info = vi.spyOn(vscode.window, "showInformationMessage");
  const modal = vi.spyOn(vscode.window, "showWarningMessage");
  const view = await openInsights(temp, [same]);
  try {
    await vi.waitFor(() => expect(view.element("#scan-notice").textContent).toContain("skipped 1 possible earlier import"));
    expect(view.element("#scan-notice").textContent).toContain("Use Import Playwright Report");
    await vi.waitFor(() => expect(view.element("#cases").textContent).toContain("earlier import lacks config and case provenance"));
    expect(view.element("#scope").textContent).toContain("1 run · 1 result");
    expect(modal).not.toHaveBeenCalled();
    expect(await fs.readdir(storage)).toEqual([`${id}.json`]);

    choose.mockResolvedValueOnce([same]);
    modal.mockResolvedValueOnce(undefined);
    view.element("#import").click();
    await vi.waitFor(() => expect(info).toHaveBeenLastCalledWith(expect.stringContaining("skipped 1 possible earlier import")));
    expect(await fs.readdir(storage)).toEqual([`${id}.json`]);

    choose.mockResolvedValueOnce([collision, changed]);
    modal.mockResolvedValueOnce("Keep separate report" as unknown as vscode.MessageItem);
    view.element("#import").click();
    await vi.waitFor(() => expect(view.element("#scope").textContent).toContain("3 runs · 3 results"));
    expect(modal).toHaveBeenCalledTimes(2);
    expect(modal).toHaveBeenLastCalledWith(expect.stringContaining("1.json"), expect.objectContaining({ modal: true }), "Keep separate report");
    expect(await fs.readFile(path.join(storage, `${id}.json`), "utf8")).toBe(original);
  } finally {await view.close();}

  const restarted = await openInsights(temp, [same, collision, changed]);
  try {
    await vi.waitFor(() => expect(restarted.element("#scan-notice").textContent).toContain("skipped 2 duplicates"));
    expect(restarted.element("#scan-notice").textContent).toContain("skipped 1 possible earlier import");
    await vi.waitFor(() => expect(restarted.element("#scope").textContent).toContain("3 runs · 3 results"));
    restarted.set("#run-selection", "0");
    if (!restarted.element("#cases").textContent?.includes("ca.config.ts")) {restarted.set("#run-selection", "1");}
    expect(restarted.element("#cases").textContent).toMatch(/ca\.config\.ts.*Passed.*Limited history/u);
    expect(restarted.element("#summary").textContent).toContain("This report may match an earlier import");
    choose.mockResolvedValueOnce([collision]);
    restarted.element("#import").click();
    await vi.waitFor(() => expect(info).toHaveBeenLastCalledWith(expect.stringContaining("skipped 1 duplicate")));
    expect(modal).toHaveBeenCalledTimes(2);
  } finally {await restarted.close();}
});

it("shows every ambiguous result and withholds cross-run claims when projects reverse or runs repeat", async () => {
  const { temp, root, history } = await fixture(() => []);
  await history.dispose();
  const inputs = [
    { names: ["ci", "ci"], outcomes: ["passed", "failed"], ids: ["ci", "ci1"], repeatEach: 1 },
    { names: ["ci", "ci"], outcomes: ["failed", "passed"], ids: ["ci", "ci1"], repeatEach: 1 },
    { names: ["ci"], outcomes: ["passed", "failed"], ids: ["ci"], repeatEach: 2 },
  ];
  const reports = await Promise.all(inputs.map(async ({ names, ids, outcomes, repeatEach }, index) => {
    const file = path.join(root, `${index}.json`);
    await fs.writeFile(file, JSON.stringify({
      config: { rootDir: root, configFile: path.join(root, "playwright.config.ts"),
        projects: names.map((name, i) => ({ name, id: ids[i], repeatEach })) }, errors: [],
      stats: { startTime: new Date(Date.now() - 1_000 + index * 100).toISOString(), duration: 12,
        expected: 1, unexpected: 1, flaky: 0, skipped: 0 },
      suites: [{ title: "checkout.spec.ts", specs: [{ title: "Approve ambiguous checkout", file: "checkout.spec.ts", line: 3, column: 1,
        tests: outcomes.map((status, i) => ({ projectId: ids[i] ?? ids[0], projectName: "ci", expectedStatus: "passed",
          results: [{ status, duration: 12 }] })) }] }],
    }));
    return vscode.Uri.file(file);
  }));
  const picker = vi.spyOn(vscode.window, "showOpenDialog").mockResolvedValueOnce(reports);
  const view = await openInsights(temp, []);
  try {
    await vi.waitFor(() => expect(view.element("#message").textContent).toContain("No"));
    view.element("#import").click();
    await vi.waitFor(() => expect(view.element("#scope").textContent).toContain("3 runs · 6 results"));
  } finally {await view.close();}

  const restarted = await openInsights(temp, []);
  try {
    await vi.waitFor(() => expect(restarted.element("#cases").textContent).toContain("repeated results have no stable identity"));
    const assertRows = (reason: string) => {
      const rows = [...restarted.element("#cases").querySelectorAll("tr")];
      expect(rows.map(row => row.cells[2]?.textContent).sort()).toEqual(["Failed", "Passed"]);
      expect(rows.map(row => row.cells[5]?.textContent)).toEqual(Array(2).fill(`History unavailable (${reason})`));
      expect(rows.map(row => row.cells[0]?.textContent)).toEqual(Array(2).fill("Approve ambiguous checkout"));
    };
    assertRows("repeated results have no stable identity");
    for (const run of ["0", "1"]) {
      restarted.set("#run-selection", run);
      assertRows("use distinct, non-empty project names");
    }
    expect(restarted.element("#frequent").textContent).toContain("No failed cases with comparable history");
    expect(picker).toHaveBeenCalledOnce();
  } finally {await restarted.close();}
});

it.each([
  { situation: "the period exceeds the result limit", first: day - 3_000, second: day - 2_000, next: day - 1_000, count: INSIGHTS_RESULT_LIMIT - 1 },
  { situation: "the rolling period advances", first: day - 7 * DAY_MS, second: day - DAY_MS, next: day, count: 1 },
])("keeps the visible run and filters when $situation", async ({ first, second, next, count }) => {
  const { temp, root } = await fixture(() => ["*.json"]);
  const firstReport = await writeReport(path.join(root, "first.json"), "Keep first checkout", first);
  const secondReport = await writeReport(path.join(root, "second.json"), "Second checkout", second);
  const view = await openInsights(temp, [firstReport, secondReport]);
  try {
    await vi.waitFor(() => expect(view.element("#scope").textContent).toContain("2 runs · 2 results"));
    view.set("#run-selection", "0");
    view.set("#query", "Keep first", "input");
    view.set("#result", "P");
    expect(view.element("#cases").textContent).toContain("Keep first checkout");
    const dates = ["#from", "#through"].map(selector => view.element<HTMLInputElement>(selector).value);
    const priorReports = view.posted.filter(update => update.type === "report").length;
    const third = await writeReport(path.join(root, "third.json"), "New checkout", next, count);
    await watchReport(third);
    await vi.waitFor(() => expect(view.posted.some(update => update.type === "catalog" && update.runs.length === 3)).toBe(true),
      { timeout: 2_500 });
    await vi.waitFor(() => {
      expect(view.posted.filter(update => update.type === "report").length).toBeGreaterThan(priorReports);
      expect(view.element("#content").hidden).toBe(false);
      expect(view.element("#cases").textContent).toContain("Keep first checkout");
    });
    expect(["#from", "#through"].map(selector => view.element<HTMLInputElement>(selector).value)).toEqual(dates);
    expect(view.element<HTMLInputElement>("#query").value).toBe("Keep first");
    expect(view.element<HTMLSelectElement>("#result").value).toBe("P");
    if (count > 1) {
      const catalog = view.posted.filter(update => update.type === "catalog").find(update => update.runs.length === 3);
      expect(view.element<HTMLSelectElement>("#single-run").value).toBe(catalog?.runs[0]?.id);
    }
  } finally {await view.close();}
}, 8_000);

it("keeps the last good view with quiet feedback when a watched report cannot be saved or the catalog read", async () => {
  const { temp, root } = await fixture(() => ["*.json"]);
  const first = await writeReport(path.join(root, "first.json"), "Recorded checkout");
  const second = await writeReport(path.join(root, "second.json"), "Blocked checkout");
  const warning = vi.spyOn(vscode.window, "showWarningMessage");
  const view = await openInsights(temp, [first]);
  const history = path.join(temp, "test-insights", "v1");
  const readDirectory = fs.readdir;
  try {
    await vi.waitFor(() => expect(view.element("#cases").textContent).toContain("Recorded checkout"));
    const blocked = vi.spyOn(fs, "readdir").mockImplementation((...args) => args[0] === history
      ? Promise.reject(Object.assign(new Error("fixture read denied"), { code: "EACCES" })) : readDirectory(...args));
    await watchReport(second);
    await vi.waitFor(() => expect(view.element("#storage-notice").textContent).toContain("could not refresh workspace history"));
    expect(view.element("#scan-notice").textContent).toContain("rejected 1 file");
    expect(view.element("#content").hidden).toBe(false);
    expect(view.element("#cases").textContent).toContain("Recorded checkout");
    expect(warning).not.toHaveBeenCalled();
    blocked.mockRestore();

    await watchReport(first);
    await vi.waitFor(() => expect(view.element("#scan-notice").textContent).toContain("skipped 1 duplicate"));
    expect(view.element("#cases").textContent).toContain("Recorded checkout");
    expect(await fs.readdir(history)).toHaveLength(1);
  } finally {await view.close();}
});

it("keeps exports disabled until the refreshed scope and displayed report agree", async () => {
  const { temp, root } = await fixture(() => ["*.json"]);
  const first = await writeReport(path.join(root, "first.json"), "First expense", day - 5_000);
  const second = await writeReport(path.join(root, "second.json"), "Second expense", day - 3_000);
  const view = await openInsights(temp, [first, second]);
  const history = path.join(temp, "test-insights", "v1");
  const target = vscode.Uri.file(path.join(temp, "selected.csv"));
  const selectExport = vi.spyOn(vscode.window, "showSaveDialog").mockResolvedValue(target);
  const originalWrite = vscode.workspace.fs.writeFile;
  const writeExport = vi.fn<typeof originalWrite>().mockResolvedValue(undefined);
  vscode.workspace.fs.writeFile = writeExport;
  const exportsDisabled = (): void => {
    for (const type of ["csv", "html", "pdf"]) {
      const button = view.element<HTMLButtonElement>(`#${type}`);
      expect(button.disabled).toBe(true);
      button.click();
    }
  };
  let rejectRead!: (error: Error) => void;
  const delayed = new Promise<never>((_resolve, reject) => {rejectRead = reject;});
  delayed.catch(() => undefined);
  const failure = Object.assign(new Error("temporary history read fault"), { code: "EIO" });
  try {
    await vi.waitFor(() => expect(view.element("#cases").textContent).toContain("Second expense"));
    const readDirectory = fs.readdir;
    let reads = 0;
    const injected = vi.spyOn(fs, "readdir").mockImplementation((...args) => args[0] === history && ++reads === 3
      ? delayed : readDirectory(...args));
    const third = await writeReport(path.join(root, "large.json"), "Bulk expense", day - 1_000, INSIGHTS_RESULT_LIMIT - 1);
    await watchReport(third);
    await vi.waitFor(() => expect(reads).toBe(3), { timeout: 2_500 });
    expect(view.element("#scope").textContent).toContain("2 runs · 2 results");
    exportsDisabled();

    rejectRead(failure);
    await vi.waitFor(() => expect(view.element("#storage-notice").textContent).toContain("could not refresh the selected report"));
    injected.mockRestore();
    view.set("#run-selection", "0");
    expect(view.element("#cases").textContent).toContain("First expense");
    exportsDisabled();
    expect(selectExport).not.toHaveBeenCalled();

    view.element<HTMLButtonElement>("#scan-reports").click();
    await vi.waitFor(() => {
      expect(view.element("#scope").textContent).toContain("1 run · 1 result");
      expect(view.element("#cases").textContent).toContain("First expense");
      expect(view.element<HTMLButtonElement>("#csv").disabled).toBe(false);
    });
    view.element<HTMLButtonElement>("#csv").click();
    await vi.waitFor(() => expect(writeExport).toHaveBeenCalledOnce());
    expect(writeExport.mock.calls[0]?.[0]).toEqual(target);
    const csv = Buffer.from(writeExport.mock.calls[0]![1]).toString("utf8");
    expect(csv).toContain("First expense");
    expect(csv).not.toMatch(/Second expense|Bulk expense/);
  } finally {
    vscode.workspace.fs.writeFile = originalWrite;
    rejectRead(failure);
    await view.close();
  }
}, 8_000);

it("blocks exports from scan start through a failed catalog refresh after a report is saved", async () => {
  const { temp, root } = await fixture(() => ["*.json"]);
  const first = await writeReport(path.join(root, "first.json"), "First booking", day - 5_000);
  const second = await writeReport(path.join(root, "second.json"), "Second booking", day - 3_000);
  const view = await openInsights(temp, [first, second]);
  const history = path.join(temp, "test-insights", "v1");
  const target = vscode.Uri.file(path.join(temp, "bookings.csv"));
  const selectExport = vi.spyOn(vscode.window, "showSaveDialog").mockResolvedValue(target);
  const originalWrite = vscode.workspace.fs.writeFile;
  const writeExport = vi.fn<typeof originalWrite>().mockResolvedValue(undefined);
  vscode.workspace.fs.writeFile = writeExport;
  let releaseLink!: () => void;
  let rejectCatalog!: (error: Error) => void;
  const waitToLink = new Promise<void>(resolve => {releaseLink = resolve;});
  const catalog = new Promise<never>((_resolve, reject) => {rejectCatalog = reject;});
  catalog.catch(() => undefined);
  const failure = Object.assign(new Error("fixture catalog read fault"), { code: "EIO" });
  const exportButtons = () => ["csv", "html", "pdf"].map(type => view.element<HTMLButtonElement>(`#${type}`));
  try {
    await vi.waitFor(() => expect(view.element("#scope").textContent).toContain("2 runs · 2 results"));
    view.set("#run-selection", "0");
    expect(view.element("#cases").textContent).toContain("First booking");
    expect(exportButtons().every(button => !button.disabled)).toBe(true);
    const linkFile = fs.link;
    let linking = false;
    let committed = false;
    vi.spyOn(fs, "link").mockImplementationOnce(async (...args) => {
      linking = true;
      await waitToLink;
      await linkFile(...args);
      committed = true;
    });
    const readDirectory = fs.readdir;
    let catalogReading = false;
    const blocked = vi.spyOn(fs, "readdir").mockImplementation((...args) => {
      if (args[0] !== history || !committed || catalogReading) {return readDirectory(...args);}
      catalogReading = true;
      return catalog;
    });
    const third = await writeReport(path.join(root, "third.json"), "New invisible booking", day - 1_000);
    await watchReport(third);
    await vi.waitFor(() => expect(linking).toBe(true));
    const disabledWhileSaving = exportButtons().every(button => button.disabled);
    releaseLink();
    await vi.waitFor(() => expect(catalogReading).toBe(true));
    const disabledWhileRefreshing = exportButtons().every(button => button.disabled);
    rejectCatalog(failure);
    await vi.waitFor(() => expect(view.element("#storage-notice").textContent).toContain("could not refresh workspace history"));
    blocked.mockRestore();
    expect(await fs.readdir(history)).toHaveLength(3);
    expect(view.element("#scope").textContent).toContain("2 runs · 2 results");
    expect(view.element("#cases").textContent).toContain("First booking");
    expect(exportButtons().every(button => button.disabled)).toBe(true);
    expect(disabledWhileSaving).toBe(true);
    expect(disabledWhileRefreshing).toBe(true);
    exportButtons().forEach(button => button.click());
    expect(selectExport).not.toHaveBeenCalled();

    const failedRetry = vi.spyOn(fs, "readdir").mockImplementation((...args) => args[0] === history
      ? Promise.reject(failure) : readDirectory(...args));
    view.set("#period", "3");
    await vi.waitFor(() => expect(view.element("#message").textContent).toContain("select Scan reports to retry"));
    expect(exportButtons().every(button => button.disabled)).toBe(true);
    failedRetry.mockRestore();

    view.set("#period", "7");
    await vi.waitFor(() => {
      expect(view.element("#scope").textContent).toContain("3 runs · 3 results");
      expect(exportButtons().every(button => !button.disabled)).toBe(true);
    });
    expect(view.element("#cases").textContent).toContain("First booking");
    view.element<HTMLButtonElement>("#csv").click();
    await vi.waitFor(() => expect(writeExport).toHaveBeenCalledOnce());
    expect(writeExport.mock.calls[0]?.[0]).toEqual(target);
    const csv = Buffer.from(writeExport.mock.calls[0]![1]).toString("utf8");
    for (const name of ["First booking", "Second booking", "New invisible booking"]) {expect(csv).toContain(name);}
  } finally {
    vscode.workspace.fs.writeFile = originalWrite;
    releaseLink();
    rejectCatalog(failure);
    await view.close();
  }
}, 8_000);

it("blocks exports when one refreshed run cannot be read and exports the recovered report snapshot", async () => {
  const { temp, root } = await fixture(() => ["*.json"]);
  const first = await writeReport(path.join(root, "first.json"), "First receipt", day - 5_000);
  const second = await writeReport(path.join(root, "second.json"), "Second receipt", day - 3_000);
  const view = await openInsights(temp, [first, second]);
  const history = path.join(temp, "test-insights", "v1");
  const target = vscode.Uri.file(path.join(temp, "receipts.csv"));
  const selectExport = vi.spyOn(vscode.window, "showSaveDialog").mockResolvedValue(target);
  const originalWrite = vscode.workspace.fs.writeFile;
  const writeExport = vi.fn<typeof originalWrite>().mockResolvedValue(undefined);
  vscode.workspace.fs.writeFile = writeExport;
  const buttons = () => ["csv", "html", "pdf"].map(type => view.element<HTMLButtonElement>(`#${type}`));
  const open = fs.open;
  const failure = Object.assign(new Error("one unavailable run"), { code: "EIO" });
  try {
    await vi.waitFor(() => expect(view.element("#scope").textContent).toContain("2 runs · 2 results"));
    view.set("#run-selection", "0");
    let failed = false;
    const read = vi.spyOn(fs, "open").mockImplementation((...args) => {
      const catalog = view.posted.find(update => update.type === "catalog" && update.runs.length === 3);
      const newest = catalog?.type === "catalog" ? catalog.runs.at(-1)?.id : undefined;
      if (!failed && newest && args[0] === path.join(history, `${newest}.json`)) {
        failed = true;
        return Promise.reject(failure);
      }
      return open(...args);
    });
    const third = await writeReport(path.join(root, "third.json"), "New receipt", day - 1_000);
    await watchReport(third);
    await vi.waitFor(() => {
      expect(failed).toBe(true);
      expect(view.element("#storage-notice").hidden).toBe(false);
    });
    expect(view.element("#scope").textContent).toContain("2 runs · 2 results");
    expect(view.element("#cases").textContent).toContain("First receipt");
    expect(buttons().every(button => button.disabled)).toBe(true);
    buttons().forEach(button => button.click());
    expect(selectExport).not.toHaveBeenCalled();

    view.element("#scan-reports").click();
    await vi.waitFor(() => {
      expect(view.element("#scope").textContent).toContain("3 runs · 3 results");
      expect(buttons().every(button => !button.disabled)).toBe(true);
    });
    read.mockImplementation((...args) => String(args[0]).startsWith(history + path.sep)
      ? Promise.reject(failure) : open(...args));
    view.element("#csv").click();
    await vi.waitFor(() => expect(writeExport).toHaveBeenCalledOnce());
    const csv = Buffer.from(writeExport.mock.calls[0]![1]).toString("utf8");
    for (const title of ["First receipt", "Second receipt", "New receipt"]) {expect(csv).toContain(title);}
  } finally {
    vscode.workspace.fs.writeFile = originalWrite;
    await view.close();
  }
}, 8_000);

it("ignores an old report during an overlapping scan and restores exports after the scope is cleared", async () => {
  let paths = ["*.json"];
  const { temp, root } = await fixture(() => paths);
  const first = await writeReport(path.join(root, "first.json"), "First checkout", day - 5_000);
  const second = await writeReport(path.join(root, "second.json"), "Second checkout", day - 3_000);
  const configuration = new vscode.EventEmitter<vscode.ConfigurationChangeEvent>();
  vi.spyOn(vscode.workspace, "onDidChangeConfiguration").mockImplementation(configuration.event);
  const view = await openInsights(temp, [first, second]);
  let releaseReport!: () => void;
  let releaseRead!: () => void;
  const waitForReport = new Promise<void>(resolve => {releaseReport = resolve;});
  const waitForRead = new Promise<void>(resolve => {releaseRead = resolve;});
  try {
    await vi.waitFor(() => expect(view.element("#scope").textContent).toContain("2 runs · 2 results"));
    view.set("#run-selection", "0");
    const report = TestInsightsHistory.prototype.report;
    let oldReportReady = false;
    const oldTitle = "Delayed checkout snapshot";
    vi.spyOn(TestInsightsHistory.prototype, "report").mockImplementation(async function (this: TestInsightsHistory, period) {
      const runs = await report.call(this, period);
      if (oldReportReady || runs.length !== 3) {return runs;}
      oldReportReady = true;
      await waitForReport;
      return runs.map(run => ({ ...run, title: oldTitle }));
    });
    const third = await writeReport(path.join(root, "third.json"), "Third checkout", day - 2_000);
    await watchReport(third);
    await vi.waitFor(() => expect(oldReportReady).toBe(true));
    expect(view.element<HTMLButtonElement>("#csv").disabled).toBe(true);

    const read = nodeEvidenceFs.read;
    let newReadStarted = false;
    vi.spyOn(nodeEvidenceFs, "read").mockImplementationOnce(async (...args) => {
      newReadStarted = true;
      await waitForRead;
      return read(...args);
    });
    const removed = await writeReport(path.join(root, "removed.json"), "Removed checkout", day - 1_000);
    await watchReport(removed);
    await vi.waitFor(() => expect(newReadStarted).toBe(true));
    paths = [];
    configuration.fire({ affectsConfiguration: () => true });
    expect(view.element("#scan-notice").textContent).toContain("Use Report locations");
    expect(view.element<HTMLButtonElement>("#csv").disabled).toBe(true);
    releaseReport();
    releaseRead();

    await vi.waitFor(() => {
      expect(view.element("#scope").textContent).toContain("3 runs · 3 results");
      expect(view.element<HTMLButtonElement>("#csv").disabled).toBe(false);
    });
    expect(view.element("#cases").textContent).toContain("First checkout");
    expect(view.posted.some(update => update.type === "report" && update.runs.some(run => run.title === oldTitle))).toBe(false);
    expect(await fs.readdir(path.join(temp, "test-insights", "v1"))).toHaveLength(3);
  } finally {
    releaseReport();
    releaseRead();
    await view.close();
    configuration.dispose();
  }
}, 8_000);

it("scans a local report and rejects a report reached through a link out of the folder", async () => {
  const { temp, root, history, messages } = await fixture(() => ["**/*.json"]);
  const imported = await writeReport(path.join(root, "checkout.json"), "Confirm a local checkout");
  const outside = path.join(temp, "outside");
  await fs.mkdir(outside);
  await writeReport(path.join(outside, "outside.json"), "Outside checkout");
  const escape = path.join(root, "escape");
  await fs.symlink(outside, escape, "junction");
  const find = vi.spyOn(vscode.workspace, "findFiles").mockResolvedValue([imported, vscode.Uri.file(path.join(escape, "outside.json"))]);
  const discovery = new ReportDiscovery(history, new WorkspaceTrust(() => true), vi.fn());
  try {
    await vi.waitFor(() => expect(discovery.current).toMatchObject({ canScan: true, notice: expect.stringContaining("rejected 1 file") }));
    expect(discovery.current.notice).toContain("Imported 1 report");
    const today = utcDay(Date.now());
    const runs = await history.report({ from: today, through: today });
    expect(runs.flatMap(run => run.results.map(({ name, status }) => [name, status]))).toEqual([["Confirm a local checkout", "P"]]);
    expect(find).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ pattern: "**/*.json" }), null, 101, expect.anything());
    expect(messages).not.toHaveBeenCalled();
  } finally {
    await discovery.dispose();
    await history.dispose();
  }
});

it("cancels a pending scan when the configured locations change and disposes retired watchers", async () => {
  let paths = ["old.json"];
  const { root, history } = await fixture(() => paths);
  const obsolete = await writeReport(path.join(root, "old.json"), "Obsolete result");
  const replacement = await writeReport(path.join(root, "new.json"), "Current result");
  const configuration = new vscode.EventEmitter<vscode.ConfigurationChangeEvent>();
  vi.spyOn(vscode.workspace, "onDidChangeConfiguration").mockImplementation(configuration.event);
  let finish!: (files: vscode.Uri[]) => void;
  const delayed = new Promise<vscode.Uri[]>(resolve => {finish = resolve;});
  const find = vi.spyOn(vscode.workspace, "findFiles").mockReturnValueOnce(delayed).mockResolvedValue([replacement]);
  const watchers = vi.spyOn(vscode.workspace, "createFileSystemWatcher");
  const read = vi.spyOn(nodeEvidenceFs, "read");
  const discovery = new ReportDiscovery(history, new WorkspaceTrust(() => true), vi.fn());
  try {
    expect(find).toHaveBeenCalledOnce();
    const firstWatcher = vi.spyOn(watchers.mock.results[0]!.value as vscode.FileSystemWatcher, "dispose");
    paths = ["new.json"];
    configuration.fire({ affectsConfiguration: () => false });
    expect(firstWatcher).not.toHaveBeenCalled();
    configuration.fire({ affectsConfiguration: () => true });
    expect(firstWatcher).toHaveBeenCalledOnce();
    expect(find.mock.calls[0]?.[3]?.isCancellationRequested).toBe(true);
    finish([obsolete]);
    await vi.waitFor(() => expect(discovery.current).toMatchObject({ canScan: true, notice: expect.stringContaining("Imported 1 report") }));
    expect(read).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("new.json"), expect.any(Number), expect.any(String), expect.any(AbortSignal));
    expect((await history.catalog()).map(run => run.count)).toEqual([1]);
    const nextWatcher = vi.spyOn(watchers.mock.results[1]!.value as vscode.FileSystemWatcher, "dispose");
    await discovery.dispose();
    expect(nextWatcher).toHaveBeenCalledOnce();
    configuration.fire({ affectsConfiguration: () => true });
    expect(find).toHaveBeenCalledTimes(2);
  } finally {
    finish([]);
    await discovery.dispose();
    await history.dispose();
    configuration.dispose();
  }
});

it("skips remote folders and invalid report locations before enforcing the shared local path limit", async () => {
  const { temp, root, history } = await fixture(() => ["../playwright/*.json"]);
  const local = { name: "local", uri: vscode.Uri.file(root), index: 0 };
  const remote = { name: "remote", uri: vscode.Uri.parse("vscode-remote://ssh-remote+box/reports"), index: 1 };
  const sibling = { name: "sibling", uri: vscode.Uri.file(path.join(temp, "sibling")), index: 2 };
  const folders = (value: vscode.WorkspaceFolder[]): void => {
    Object.defineProperty(vscode.workspace, "workspaceFolders", { configurable: true, value });
  };
  const configured = vi.mocked(vscode.workspace.getConfiguration);
  const find = vi.spyOn(vscode.workspace, "findFiles").mockResolvedValue([]);
  const trust = new WorkspaceTrust(() => true);
  const changes = new vscode.EventEmitter<vscode.WorkspaceFoldersChangeEvent>();
  vi.spyOn(vscode.workspace, "onDidChangeWorkspaceFolders").mockImplementation(changes.event);
  folders([local, remote]);
  const discovery = new ReportDiscovery(history, trust, vi.fn());
  try {
    expect(discovery.current).toMatchObject({ canScan: false, notice: expect.stringContaining("Skipped invalid Report locations") });
    expect(configured).toHaveBeenCalledExactlyOnceWith("playwrightBddRunner", local.uri);
    const patterns = Array.from({ length: Math.floor(MAX_ONE_SHOT_GLOBS / 2) + 1 }, (_, index) => `reports/${index}.json`);
    configured.mockReturnValue({ get: () => patterns } as unknown as vscode.WorkspaceConfiguration);
    folders([local, remote, sibling]);
    changes.fire({ added: [sibling], removed: [] });
    expect(discovery.current).toMatchObject({ canScan: false,
      notice: expect.stringContaining(`up to ${MAX_ONE_SHOT_GLOBS} paths across local workspace folders`) });
    expect(find).not.toHaveBeenCalled();

    configured.mockReturnValue({ get: () => ["*.json"] } as unknown as vscode.WorkspaceConfiguration);
    vi.mocked(vscode.workspace.getWorkspaceFolder).mockImplementation(uri => uri.fsPath.startsWith(root) ? local : sibling);
    const matches = (folder: vscode.WorkspaceFolder, size: number) => Array.from({ length: size }, (_, index) =>
      vscode.Uri.joinPath(folder.uri, `${index}.json`));
    find.mockResolvedValueOnce([...matches(local, 60), remote.uri]).mockResolvedValueOnce(matches(sibling, 41));
    const read = vi.spyOn(nodeEvidenceFs, "read");
    changes.fire({ added: [], removed: [] });
    await vi.waitFor(() => expect(discovery.current).toMatchObject({ canScan: true, notice: expect.stringContaining("matched more than") }));
    expect(find).toHaveBeenCalledTimes(2);
    expect(read).not.toHaveBeenCalled();

    find.mockResolvedValueOnce(matches(local, REPORT_IMPORT_LIMIT + 1));
    discovery.scan();
    await vi.waitFor(() => expect(discovery.current).toMatchObject({ canScan: true, notice: expect.stringContaining("matched more than") }));
    expect(find).toHaveBeenCalledTimes(3);
    expect(await history.catalog()).toEqual([]);
  } finally {
    changes.dispose();
    await discovery.dispose();
    await history.dispose();
  }
});

it("rejects a watcher batch above the report file limit and cancels reads when trust is lost", async () => {
  const { root, history } = await fixture(() => ["*.json"]);
  const find = vi.spyOn(vscode.workspace, "findFiles").mockResolvedValue([]);
  let trusted = false;
  const trust = new WorkspaceTrust(() => trusted);
  const grant = new vscode.EventEmitter<void>();
  vi.spyOn(vscode.workspace, "onDidGrantWorkspaceTrust").mockImplementation(grant.event);
  const discovery = new ReportDiscovery(history, trust, vi.fn());
  let finish!: () => void;
  const paused = new Promise<void>(resolve => {finish = resolve;});
  try {
    expect(discovery.current).toMatchObject({ canScan: false, notice: expect.stringContaining("Trust this workspace") });
    expect(find).not.toHaveBeenCalled();
    trusted = true;
    grant.fire();
    await vi.waitFor(() => expect(discovery.current).toMatchObject({ canScan: true, notice: expect.stringContaining("No Playwright JSON reports") }));
    const read = vi.spyOn(nodeEvidenceFs, "read");
    await watchReport(vscode.Uri.parse("vscode-remote://ssh-remote+box/reports/test.json"));
    await watchReport(vscode.Uri.file(path.join(root, "screenshot.png")));
    for (let index = 0; index < REPORT_IMPORT_LIMIT; index++) {
      await watchReport(vscode.Uri.file(path.join(root, `${index}.json`)));
    }
    await watchReport(vscode.Uri.file(path.join(root, "0.json")));
    await watchReport(vscode.Uri.file(path.join(root, "overflow.json")));
    await vi.waitFor(() => expect(discovery.current.notice).toContain(`matched more than ${REPORT_IMPORT_LIMIT} files`));
    expect(read).not.toHaveBeenCalled();
    expect(find).toHaveBeenCalledOnce();

    const active = await writeReport(path.join(root, "active.json"), "Receipt to cancel");
    read.mockImplementationOnce(async () => {await paused; return Buffer.from("{}");});
    await watchReport(active);
    await vi.waitFor(() => expect(read).toHaveBeenCalledOnce());
    trusted = false;
    await watchReport(active);
    const draining = trust.dispose();
    expect(read.mock.calls[0]?.[3]?.aborted).toBe(true);
    expect(discovery.current).toMatchObject({ canScan: false, notice: expect.stringContaining("Trust this workspace") });
    finish();
    await draining;
    expect(await history.catalog()).toEqual([]);
    discovery.scan();
    expect(find).toHaveBeenCalledOnce();
  } finally {
    finish();
    grant.dispose();
    await discovery.dispose();
    await history.dispose();
  }
});

it("reports expired imports and rejects excess, unsupported, and aborted input", async () => {
  const { temp, root } = await fixture(() => []);
  const history = new TestInsightsHistory(path.join(temp, "retained"), () => 1, vi.fn());
  const expired = await writeReport(path.join(root, "expired.json"), "An expired receipt", day - 3 * DAY_MS);
  const invalid = { uri: vscode.Uri.parse("vscode-remote://ssh-remote+box/report.json") };
  try {
    const result = await importReportFiles(history, [{ uri: expired }, { uri: vscode.Uri.file("/") },
      ...Array.from({ length: REPORT_IMPORT_LIMIT - 1 }, () => invalid)]);
    expect(result).toMatchObject({ expired: 1, rejected: REPORT_IMPORT_LIMIT });
    expect(result.summary).toContain("skipped 1 expired report");
    expect(result.detail).toContain(`1 additional files: import is limited to ${REPORT_IMPORT_LIMIT} files`);
    expect(result.detail).toContain("Is not a local JSON file");
    expect(result.detail).toContain("selected file:");
    expect(result.detail).toContain("more file results");
    expect(await history.catalog()).toEqual([]);
    const abort = new AbortController();
    abort.abort();
    expect(await importReportFiles(history, [{ uri: expired }], abort.signal)).toMatchObject({
      expired: 0, rejected: 0, summary: "No reports were imported",
    });
  } finally {
    await history.dispose();
  }
});

it("reports oversized manual and automatic reads without recording history", async () => {
  const { root, history } = await fixture(() => []);
  const oversized = path.join(root, "oversized.json");
  await fs.writeFile(oversized, "");
  await fs.truncate(oversized, EXECUTION_LIMITS.reportBytesPerRun + 1);
  const uri = vscode.Uri.file(oversized);
  try {
    const result = await importReportFiles(history, [{ uri }, { uri, root }]);
    expect(result).toMatchObject({ rejected: 2, summary: "rejected 2 files" });
    expect(result.detail.match(/Exceeds the .*? MiB import limit/g)).toHaveLength(2);
    expect(await history.catalog()).toEqual([]);
  } finally {
    await history.dispose();
  }
});
