import * as fs from "node:fs/promises";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { JSDOM } from "jsdom";
import { expect, it, vi } from "vitest";
import * as vscode from "vscode";
import { ExtensionConfig } from "../../core/extension-config";
import { DefectHistory, type CapturedFailure } from "../../defects/defect-history";
import { FeatureParser } from "../../parsers/feature-parser";
import { TestInsights } from "../../test-insights/panel";
import { renderTestInsightsDocument } from "../../test-insights/report-document";
import { importReportFiles } from "../../test-insights/report-import";
import { TestInsightsHistory } from "../../test-insights/history";
import { attachKnownBugs, captureTestInsights } from "../../test-insights/capture";
import { RunArtifactStore, observeRunCaptures, scopeArtifactDetails } from "../../traceability/run-artifact-store";
import { Logger } from "../../utils/logger";
import { PlaywrightJsonParser } from "../../utils/playwright-json-parser";
import { insightsCsv } from "../../webview/test-insights-csv";
import { DAY_MS, parseInsightsRequest, periodError, utcDay, type InsightResult, type InsightReportRun } from "../../webview/test-insights-protocol";
import { browserClientCode } from "./helpers/browser-client-bundle.mjs";

function state(): vscode.Memento {
  const values = new Map();
  return { keys: () => [...values.keys()], get: (key: string) => values.get(key), update: async (key, value) => {
    values.set(key, structuredClone(value));
  } };
}

const logger = Logger.create();
const parser = PlaywrightJsonParser.create(logger);
const literalTitle = '<template><strong>Literal checkout input</strong></template>';
const specName = "Pay with Visa";
const longCaseName = "SubscriptionCancellationRejectedWhenMerchantSettlementIsAlreadyInProgressForCorporateBilling";

it("imports real Playwright reports through the toolbar and separates UK and US history after restart", async () => {
  const directory = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "specwright-insights-config-")));
  const config = ExtensionConfig.create(undefined, false);
  const context = { storageUri: vscode.Uri.file(directory), extensionUri: vscode.Uri.file(directory) } as vscode.ExtensionContext;
  const picker = vi.spyOn(vscode.window, "showOpenDialog");
  const info = vi.spyOn(vscode.window, "showInformationMessage");
  let dom: JSDOM | undefined;
  let view: TestInsights | undefined;
  let receive: ((message: unknown) => void) | undefined;
  const webview = {
    html: "", asWebviewUri: (uri: vscode.Uri) => uri,
    onDidReceiveMessage: (callback: (value: unknown) => void) => {receive = callback; return { dispose() {} };},
    postMessage: async (data: unknown) => {
      if (dom) {dom.window.dispatchEvent(new dom.window.MessageEvent("message", { data: structuredClone(data) }));}
      return true;
    },
  };
  const create = vi.spyOn(vscode.window, "createWebviewPanel").mockReturnValue({
    webview, dispose() {}, onDidDispose: () => ({ dispose() {} }),
  } as unknown as vscode.WebviewPanel);
  try {
    await fs.mkdir(path.join(directory, "payments"));
    await fs.writeFile(path.join(directory, "payments", "checkout.spec.cjs"), `const { test, expect } = require(${JSON.stringify(require.resolve("@playwright/test"))});
test('approve', async ({}, info) => expect(info.project.use.locale).toBe('en-US'));
if (process.env.SPECWRIGHT_CASE_ORDERS) {
  const methods = process.env.SPECWRIGHT_CASE_ORDERS === 'reverse' ? ['bank', 'card'] : ['card', 'bank'];
  for (const method of methods) {
    test.describe('routing-' + 'x'.repeat(1024) + '-' + method, () => {
      test.describe('common-' + 'x'.repeat(300), () => {
        test('authorize route', async () => expect(method).toBe('card'));
      });
    });
    test.describe(method === 'bank' ? 'account ' : 'account', () => {
      test('authorize space', async () => expect(method).toBe('card'));
    });
  }
}`);
    for (const [country, locale] of [["uk", "en-GB"], ["us", "en-US"]]) {
      await fs.writeFile(path.join(directory, `${country}.config.cjs`),
        `module.exports = { testMatch: 'checkout.spec.cjs', projects: [{name: 'ci', use: {locale: '${locale}'}}] };`);
    }
    const runCli = promisify(execFile);
    const files: vscode.Uri[] = [];
    for (const country of ["uk", "us", "uk"]) {
      const report = path.join(directory, `${country}-${files.length}.json`);
      const outcome = await runCli(process.execPath, [require.resolve("@playwright/test/cli"), "test",
        "--config", `${country}.config.cjs`, "--reporter=json", "--workers=1"], {
        cwd: directory, env: { ...process.env, PLAYWRIGHT_JSON_OUTPUT_FILE: report,
          SPECWRIGHT_CASE_ORDERS: country === "uk" ? files.length ? "reverse" : "first" : "" },
      }).then(() => 0, (error: { code: unknown }) => error.code);
      expect(outcome).toBe(country === "uk" ? 1 : 0);
      files.push(vscode.Uri.file(report));
    }
    const code = await browserClientCode("test-insights");
    const open = () => {
      view = new TestInsights(context, config, new DefectHistory(state(), FeatureParser.create(logger)), logger, () => "");
      view.open();
      const browser = new JSDOM(webview.html, { pretendToBeVisual: true, runScripts: "outside-only" });
      dom = browser;
      browser.window.HTMLElement.prototype.scrollIntoView = () => undefined;
      Object.defineProperty(browser.window, "acquireVsCodeApi", { value: () => ({ postMessage: receive,
        getState: () => undefined, setState: () => undefined }) });
      browser.window.eval(code);
      return <T extends HTMLElement = HTMLElement>(selector: string): T => browser.window.document.querySelector<T>(selector)!;
    };
    const initial = open();
    await vi.waitFor(() => expect(initial("#message").textContent).toContain("No"));
    picker.mockResolvedValueOnce(files);
    initial("#import").click();
    await vi.waitFor(() => expect(initial("#cases").textContent).toContain("Recurring failure"));
    await view!.dispose();
    dom!.window.close();
    const reopened = open();
    await vi.waitFor(() => expect(reopened("#cases").textContent).toContain("Recurring failure"));
    const query = reopened<HTMLInputElement>("#query");
    const search = (value: string) => {
      query.value = value;
      query.dispatchEvent(new dom!.window.Event("input"));
      return [...dom!.window.document.querySelectorAll("#cases tr")].map(row => row.textContent);
    };
    expect(search("approve")).toEqual([expect.stringMatching(/approve.*uk\.config\.cjs.*Failed.*Recurring failure/u)]);
    expect(search("-bank")).toEqual([expect.stringMatching(/authorize route.*-bank.*Failed.*Recurring failure/u)]);
    expect(search("-card")).toEqual([expect.stringMatching(/authorize route.*-card.*Passed.*Passing/u)]);
    expect(search("1 trailing space")).toEqual([expect.stringMatching(/authorize space.*account \(1 trailing space\).*Failed.*Recurring failure/u)]);
    const accountRows = search("account");
    expect(accountRows).toContainEqual(expect.stringMatching(/authorize space.*account · ci.*Passed.*Passing/u));
    expect(accountRows).toHaveLength(2);
    search("approve");
    const runSelection = reopened<HTMLSelectElement>("#run-selection");
    runSelection.value = "1";
    runSelection.dispatchEvent(new dom!.window.Event("change"));
    expect(reopened("#cases").textContent).toMatch(/approve.*us\.config\.cjs.*Passed.*Limited history/u);
    expect(reopened("#cases").textContent).not.toContain("Passing again");
    expect(reopened("#ranking").textContent).toContain("2 of 2");
    const scope = reopened("#scope");
    // A duplicate refresh can show the same totals, so wait for the next render.
    const previousScope = scope.firstChild;
    picker.mockResolvedValueOnce([files[0]!]);
    reopened("#import").click();
    await vi.waitFor(() => {
      expect(scope.firstChild).not.toBe(previousScope);
      expect(scope.textContent).toMatch(/ · 3 runs · 11 results$/u);
    });
    expect(info).toHaveBeenLastCalledWith(expect.stringContaining("skipped 1 duplicate"));
    const storage = path.join(directory, "test-insights", "v1");
    const saved = await fs.readdir(storage);
    expect(saved).toHaveLength(3);
    for (const file of saved) {expect(await fs.readFile(path.join(storage, file), "utf8")).not.toContain(directory);}
  } finally {
    await view?.dispose();
    dom?.window.close();
    create.mockRestore();
    picker.mockRestore();
    info.mockRestore();
    await fs.rm(directory, { recursive: true, force: true });
  }
}, 20_000);

function playwrightResults(root: string, phase: number) {
  const config = { configFile: path.join(root, "playwright.config.ts"), projects: [
    { id: "chromium", metadata: { environment: "Staging" } },
    { id: "firefox", metadata: { environment: "Preview" } },
  ] };
  const specs = Array.from({ length: 26 }, (_, i) => {
    const test = (projectId: string, statuses: readonly string[]) => ({
      projectId, projectName: projectId,
      annotations: [{ type: "bdd-source", description: `checkout.feature:${i + 3}` }],
      results: statuses.map((status, attempt) => ({ status, duration: i === 0 ? 31_000 - attempt * 1000 : 500,
        error: { message: "not captured by insights" } })),
    });
    return { file: "checkout.spec.ts", title: [specName, literalTitle, longCaseName][i] ?? `Checkout case ${i}`, line: i + 1,
      tests: i === 0 ? [
        test("chromium", phase === 2 ? ["failed", "passed"] : ["failed"]),
        test("firefox", ["skipped"]),
      ] : [test("chromium", ["passed"])] };
  });
  return scopeArtifactDetails(parser.parse(JSON.stringify({ config, suites: [{ specs }] })), undefined, root);
}

it("renders real recorded checkout runs in the bundled report and exports only the chosen period", async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "specwright-test-insights-ui-"));
  const workspaceState = state();
  const defects = new DefectHistory(workspaceState, FeatureParser.create(logger));
  const browserCode = await browserClientCode("test-insights");
  const catalog = vi.spyOn(TestInsightsHistory.prototype, "catalog");
  const saved = new Map<string, string>();
  const saveDialog = vi.spyOn(vscode.window, "showSaveDialog");
  const confirm = vi.spyOn(vscode.window, "showWarningMessage");
  const cleanup = vi.spyOn(vscode.window, "showQuickPick");
  const chooseCleanup = (choice: "selected" | "older" | "all") => {
    cleanup.mockImplementationOnce(async (items: any) => items.find(({ scope }: { scope: string }) => scope === choice));
  };
  const external = vi.spyOn(vscode.env, "openExternal").mockResolvedValue(true);
  const dateDialog = vi.spyOn(vscode.window, "showInputBox");
  const info = vi.spyOn(vscode.window, "showInformationMessage");
  const folders = vscode.workspace as { workspaceFolders: readonly vscode.WorkspaceFolder[] | undefined };
  const originalFolders = folders.workspaceFolders;
  folders.workspaceFolders = [{ uri: vscode.Uri.file(directory), index: 0, name: "checkout" }];
  const configuration = vi.spyOn(vscode.workspace, "getConfiguration").mockReturnValue({
    get: (_key: string, fallback: unknown) => fallback,
    inspect: () => ({ globalValue: 0, workspaceValue: 1 }),
  } as unknown as vscode.WorkspaceConfiguration);
  const posted: unknown[] = [];
  const oldWrite = vscode.workspace.fs.writeFile;
  vscode.workspace.fs.writeFile = async (uri, bytes) => {saved.set(uri.fsPath, Buffer.from(bytes).toString("utf8"));};
  let handleDispose: (() => void) | undefined;
  let receive: ((value: unknown) => void) | undefined;
  let dom: JSDOM | undefined;
  let view: TestInsights | undefined;
  const reveal = vi.fn();
  const webview = {
    html: "", asWebviewUri: (uri: vscode.Uri) => uri,
    onDidReceiveMessage: (callback: (value: unknown) => void) => {receive = callback; return { dispose() {} };},
    postMessage: async (value: unknown) => {
      posted.push(value);
      if (dom) {dom.window.dispatchEvent(new dom.window.MessageEvent("message", { data: value }));}
      return true;
    },
  };
  const create = vi.spyOn(vscode.window, "createWebviewPanel").mockReturnValue({
    webview, reveal, dispose: () => handleDispose?.(),
    onDidDispose: (callback: () => void) => {handleDispose = callback; return { dispose() {} };},
  } as unknown as vscode.WebviewPanel);
  try {
    await fs.mkdir(path.join(directory, "dist"));
    await fs.writeFile(path.join(directory, "dist", "test-insights.js"), browserCode);
    const context = { storageUri: vscode.Uri.file(directory), extensionUri: vscode.Uri.file(directory) } as vscode.ExtensionContext;
    view = new TestInsights(context, ExtensionConfig.create(undefined, false), defects, logger, () => "Default");
    const store = new RunArtifactStore(workspaceState, logger, observeRunCaptures(logger, { Defects: defects, Insights: view.capture }));
    const ids: string[] = [];
    for (const phase of [1, 2, 3]) {
      const handle = store.beginBatch(phase === 2 ? { kind: "tag-expression", expression: `@${longCaseName}` } : { kind: "suite" });
      await store.contributeShard(handle, {
        workingDir: directory, workspaceRoot: directory, command: "playwright test", success: phase === 2, exitCode: phase === 2 ? 0 : 1,
        details: playwrightResults(directory, phase),
      });
      ids.push(store.sealBatch(handle, "complete")!.id);
      await defects.ready();
    }
    const defect = defects.list().find(({ id }) => id === ids[2])!;
    await defects.editFailure(defect.id, defect.failures[0]!.id, (failure) =>
      ({ ...failure, report: { kind: "linked", site: "shop.atlassian.net", key: "TEAM-SHOP-305" } }));
    view.open();
    view.open();
    expect(reveal).toHaveBeenCalledOnce();
    const documentUri = create.mock.calls[0]?.[0];
    expect(documentUri).toBe("playwrightBddRunner.testInsights");
    dom = new JSDOM(webview.html, { pretendToBeVisual: true, runScripts: "outside-only" });
    dom.window.HTMLElement.prototype.scrollIntoView = () => undefined;
    Object.defineProperty(dom.window, "acquireVsCodeApi", { value: () => ({ postMessage: receive, getState: () => undefined, setState: () => undefined }) });
    const document = dom.window.document;
    dom.window.eval(browserCode);
    const find = <T extends HTMLElement = HTMLElement>(selector: string): T => document.querySelector<T>(selector)!;
    const set = (selector: string, value: string, event = "change"): void => {
      find<HTMLInputElement>(selector).value = value;
      find(selector).dispatchEvent(new dom!.window.Event(event));
    };
    await vi.waitFor(() => expect(find("#scope").textContent).toMatch(/3 runs · 81 results/));
    expect(find(".workspace-breadcrumb small").textContent).toBe("Quality / Test Insights");
    expect(find("#csv").classList).toContain("workspace-action--primary");
    expect(find("#summary").textContent).toContain("27 cases");
    expect(find("#ranking").textContent).toContain("2 of 3");
    expect(find("#ranking").textContent).toContain("TEAM-SHOP-305");
    const reportStyles = document.querySelector("style")?.textContent ?? "";
    expect(reportStyles).toMatch(/@media screen\{[\s\S]*?th\{position:sticky;top:0/);
    expect(reportStyles).toMatch(/@media screen\{[\s\S]*?th:first-child,td:first-child\{position:sticky;left:0/);
    const sections = [...document.querySelectorAll<HTMLAnchorElement>("#section-navigation a")];
    expect(sections.map((link) => link.getAttribute("href"))).toEqual([
      "#summary", "#leaders", "#report",
    ]);
    const leaders = find("#leaders");
    const scrollToLeaders = vi.fn();
    leaders.scrollIntoView = scrollToLeaders;
    sections[1]!.click();
    expect(scrollToLeaders).toHaveBeenCalledOnce();
    expect(document.activeElement).toBe(leaders);
    expect(find("#summary").classList).toContain("workspace-panel");
    expect(find("#cases").closest("table")?.classList).toContain("workspace-table");
    expect(find("#cases").textContent).toContain(literalTitle);
    expect(document.querySelector("#cases strong")).toBeNull();
    expect(find("#cases").textContent).toContain("Pay with Visa");
    expect(find("#cases tr:first-child").textContent).toMatch(/chromium · Staging.*Failed.*31s/);
    expect(find(".pager .range").textContent).toContain("1–25 of 27 cases");
    const detailScroll = find("#cases").closest<HTMLElement>(".scroll")!;
    detailScroll.scrollTop = 80;
    detailScroll.scrollLeft = 80;
    set("#query", "visa", "input");
    expect(detailScroll.scrollTop).toBe(0);
    expect(detailScroll.scrollLeft).toBe(0);
    set("#query", "", "input");
    detailScroll.scrollTop = 80;
    detailScroll.scrollLeft = 80;
    find("nav.pager:last-of-type button[data-move=next]").click();
    expect(detailScroll.scrollTop).toBe(0);
    expect(detailScroll.scrollLeft).toBe(0);
    expect(find(".pager .range").textContent).toContain("26–27 of 27 cases");
    const catalogReads = catalog.mock.calls.length;
    await defects.editFields([{ runId: defect.id, failureId: defect.failures[0]!.id, field: "summary", value: "Visa draft" }]);
    await Promise.all(catalog.mock.results.slice(catalogReads).map(({ value }) => value));
    expect(find(".pager .range").textContent).toContain("26–27 of 27 cases");
    expect(defects.list()[0]?.failures[0]?.draft?.summary).toBe("Visa draft");
    find(".pager button[data-move=prev]").click();
    find(".pager button[data-move=last]").click();
    find(".pager button[data-move=first]").click();
    set(".pager input", "999");
    expect(find(".pager .range").textContent).toContain("26–27 of 27 cases");
    set(".pager input", "");
    expect(find(".pager .range").textContent).toContain("1–25 of 27 cases");
    set("#size", "100");
    expect(document.querySelectorAll("#cases tr")).toHaveLength(27);
    find("#ranking button").click();
    expect(find("#details").textContent).toContain("2 failures in 3 executions");
    expect(document.querySelectorAll("#cases tr")).toHaveLength(1);
    set("#query", "team-shop-305", "input");
    expect(find("#cases").textContent).toContain("TEAM-SHOP-305");
    set("#query", "", "input");
    find('#cases button[data-index="1"]').click();
    expect(find("#cases tr:first-child").textContent).toMatch(/Passed on retry.*1m 1s.*Needed retry/);
    expect(find("#cases").textContent).not.toContain("TEAM-SHOP-305");
    set("#query", "team-shop-305", "input");
    expect(find("#empty").hidden).toBe(false);
    set("#query", "firefox", "input");
    set("#result", "S");
    expect(find("#cases").textContent).toMatch(/firefox · Preview.*Skipped/);
    set("#query", "no matching scenario", "input");
    expect(find("#empty").hidden).toBe(false);
    set("#query", "", "input");
    set("#result", "");
    find('#times button[data-index="2"]').click();
    expect(find("#heading").textContent).toContain(ids[2]!.slice(0, 8));
    detailScroll.scrollTop = 80;
    detailScroll.scrollLeft = 80;
    set("#run-selection", "1");
    expect(detailScroll.scrollTop).toBe(0);
    expect(detailScroll.scrollLeft).toBe(0);
    expect(find("#heading").textContent).toContain(ids[1]!.slice(0, 8));
    set("#period", "1");
    await vi.waitFor(() => expect(find("#scope").textContent).toMatch(/81 results/));
    set("#from", "2099-01-01", "input");
    expect(find("#message").textContent).toMatch(/start date/);
    expect(find<HTMLButtonElement>("#csv").disabled).toBe(true);
    set("#through", "2099-01-01", "input");
    expect(find("#message").textContent).toMatch(/No runs/);
    find("#resetPeriod").click();
    await vi.waitFor(() => expect(find("#scope").textContent).toMatch(/81 results/));

    set("#run-selection", "1");
    const files = path.join(directory, "test-insights", "v1");
    const corrupted = path.join(files, `${randomUUID()}.json`);
    await fs.writeFile(corrupted, "unreadable run summary");
    receive?.({ type: "ready" });
    await vi.waitFor(() => expect(find("#storage-notice").textContent).toMatch(/could not be read/));
    await vi.waitFor(() => expect(find<HTMLButtonElement>("#csv").disabled).toBe(false));
    for (const type of ["csv", "html", "pdf"] as const) {
      const target = path.join(directory, `export-${type}`);
      saveDialog.mockResolvedValueOnce(vscode.Uri.file(target));
      find(`#${type}`).click();
      await vi.waitFor(() => expect([...saved.keys()], `saved ${type}; warnings: ${JSON.stringify(confirm.mock.calls)}`).toContain(target));
    }
    const csv = saved.get(path.join(directory, "export-csv"))!;
    expect(csv.trim().split("\n")).toHaveLength(82);
    expect(csv).toContain('"Passed on retry","61","2"');
    expect(csv).toContain('"TEAM-SHOP-305"');
    expect(csv).not.toContain("not captured by insights");
    expect(external).toHaveBeenCalledOnce();
    await vi.waitFor(() => expect(info).toHaveBeenCalledWith("Use Print / PDF in the saved report to print or save a PDF."));
    const html = saved.get(path.join(directory, "export-html"))!;
    expect(html).not.toContain(literalTitle);
    if (process.env["SPECWRIGHT_BROWSER_LAYOUT_ACCEPTANCE"] === "1") {
      const { expectWorkspaceGutters, withLayoutPage } = await import("./helpers/workspace-layout.mjs");
      const offlinePath = path.join(directory, "offline-layout.html");
      const printPath = path.join(directory, "print-layout.html");
      await Promise.all([
        fs.writeFile(offlinePath, html),
        fs.writeFile(printPath, saved.get(path.join(directory, "export-pdf"))!),
      ]);
      await withLayoutPage(async (page) => {
        const checkAxisLabels = async (medium: "screen" | "print"): Promise<void> => {
          const labels = await page.locator(".rule span").evaluateAll((elements) => elements.map((element) => {
            const text = document.createRange();
            text.selectNodeContents(element);
            return { label: element.textContent, lines: text.getClientRects().length };
          }));
          expect(labels).toHaveLength(6);
          expect(labels.filter(({ lines }) => lines !== 1), `${medium} axis labels`).toEqual([]);
        };
        await page.goto(pathToFileURL(offlinePath).href);
        expect(await page.locator("#cases").textContent()).toContain(specName);
        await checkAxisLabels("screen");
        const caption = page.locator("#summary > div:first-child small:last-child");
        expect(await caption.textContent()).toContain(longCaseName);
        expect(await caption.evaluate((element) => {
          const text = document.createRange();
          text.selectNodeContents(element);
          const right = element.parentElement!.getBoundingClientRect().right;
          return [...text.getClientRects()].every((line) => line.right <= right);
        }), "the run caption fits within its summary card").toBe(true);
        await page.getByRole("searchbox", { name: "Search cases, contexts or linked bugs" }).fill(longCaseName);
        expect(await page.locator("#cases tr").count()).toBe(1);
        expect(await page.locator("#details .screenOnly").textContent()).toContain(longCaseName);
        await expectWorkspaceGutters(page, ".workspace-header .workspace-wrap", "main");
        await page.setViewportSize({ width: 794, height: 1123 });
        await page.goto(pathToFileURL(printPath).href);
        await page.emulateMedia({ media: "print" });
        await checkAxisLabels("print");
        expect(await page.locator("#printCases").textContent()).toContain(specName);
        for (const selector of ["#summary", "#outcomes", "#times", "#printCases"]) {
          expect(await page.locator(selector).evaluate((element) => {
            const { left, right, width, height } = element.getBoundingClientRect();
            return width > 0 && height > 0 && left >= 0 && right <= innerWidth;
          }), selector).toBe(true);
        }
        expect((await page.pdf({ preferCSSPageSize: true })).subarray(0, 4).toString()).toBe("%PDF");
      });
    }
    const offline = new JSDOM(html, { pretendToBeVisual: true, runScripts: "outside-only" });
    try {
      offline.window["TextDecoder"] = TextDecoder;
      offline.window["TextEncoder"] = TextEncoder;
      offline.window.print = vi.fn();
      const script = offline.window.document.querySelector("script")!;
      offline.window.eval(script.textContent!);
      expect(offline.window.document.querySelector("#cases")!.textContent).toContain(specName);
      expect(offline.window.document.querySelector("#cases")!.textContent).not.toContain("TEAM-SHOP-305");
      expect(offline.window.document.querySelector("#storage-notice")!.textContent).toMatch(/could not be read/);
      expect(offline.window.document.querySelector("#heading")!.textContent).toContain(ids[1]!.slice(0, 8));
      offline.window.document.querySelector<HTMLButtonElement>("#pdf")!.click();
      expect(offline.window.print).toHaveBeenCalledOnce();
      const clickDownload = vi.spyOn(offline.window.HTMLAnchorElement.prototype, "click").mockImplementation(() => undefined);
      offline.window.URL.createObjectURL = vi.fn(() => "blob:csv");
      offline.window.URL.revokeObjectURL = vi.fn();
      offline.window.document.querySelector<HTMLButtonElement>("#csv")!.click();
      expect(clickDownload).toHaveBeenCalledOnce();
    } finally {offline.window.close();}

    await defects.editFailure(defect.id, defect.failures[0]!.id, (failure) =>
      ({ ...failure, report: { kind: "linked", site: "shop.atlassian.net", key: "SHOP-306" } }));
    await vi.waitFor(() => expect(find("#ranking").textContent).toContain("SHOP-306"));

    await fs.unlink(corrupted);
    const outstanding = await fs.readFile(path.join(files, `${ids[0]!}.json`), "utf8");
    const archived = { ...JSON.parse(outstanding), startedAt: Date.now() - 40 * DAY_MS };
    await fs.writeFile(path.join(files, `${ids[0]!}.json`), JSON.stringify(archived));
    chooseCleanup("older");
    dateDialog.mockImplementationOnce(async (options) => {
      expect(options?.validateInput?.("not a date")).toMatch(/YYYY-MM-DD/);
      expect(options?.validateInput?.(utcDay(Date.now()))).toBeUndefined();
      return undefined;
    });
    find("#cleanup").click();
    await vi.waitFor(() => expect(dateDialog).toHaveBeenCalledTimes(1));
    chooseCleanup("selected");
    confirm.mockResolvedValueOnce(undefined);
    find("#cleanup").click();
    await vi.waitFor(() => expect(confirm).toHaveBeenCalledTimes(1));
    expect(await fs.readdir(files)).toHaveLength(3);
    chooseCleanup("selected");
    confirm.mockResolvedValueOnce("Delete history" as unknown as vscode.MessageItem);
    find("#cleanup").click();
    await vi.waitFor(() => expect(find("#scope").textContent).toContain("1 run · 27 results"));
    expect(await fs.readdir(files)).toHaveLength(2);
    expect(defects.list()).toHaveLength(3);
    expect(store.list()).toHaveLength(3);
    expect(saved.get(path.join(directory, "export-html"))).toBe(html);
    expect(JSON.parse(await fs.readFile(path.join(files, `${ids[0]!}.json`), "utf8")).startedAt).toBe(archived.startedAt);
    chooseCleanup("older");
    dateDialog.mockResolvedValueOnce(utcDay(Date.now()));
    confirm.mockResolvedValueOnce("Delete history" as unknown as vscode.MessageItem);
    find("#cleanup").click();
    await vi.waitFor(async () => expect(await fs.readdir(files)).toHaveLength(1));
    expect(await fs.readdir(files)).not.toContain(`${ids[0]!}.json`);

    await view.dispose();
    dom.window.close();
    dom = undefined;
    view = new TestInsights(context, ExtensionConfig.create(undefined, false), defects, logger, () => "Default");
    view.open();
    expect(webview.html).toContain("test-insights.js");
    expect((await fs.readdir(files)).length).toBe(1);

    const today = utcDay(Date.now());
    const period = { from: today, through: today };
    receive?.({ type: "ready" });
    const exportDialogs = saveDialog.mock.calls.length;
    receive?.({ type: "csv", period });
    receive?.({ type: "report", period: { from: "", through: today } });
    await vi.waitFor(() => expect(posted).toContainEqual(expect.objectContaining({ type: "error", message: "Choose both dates." })));
    posted.length = 0;
    receive?.({ type: "report", period });
    await vi.waitFor(() => expect(posted).toContainEqual(expect.objectContaining({ type: "report", period })));
    for (const other of [{ ...period, from: "1900-01-01" }, { ...period, through: "2099-01-01" }, { ...period, runId: "different-run" }]) {
      receive?.({ type: "csv", period: other });
      expect(saveDialog).toHaveBeenCalledTimes(exportDialogs);
      await Promise.resolve();
    }
    external.mockResolvedValueOnce(false);
    saveDialog.mockResolvedValueOnce(vscode.Uri.file(path.join(directory, "print-fallback.html")));
    receive?.({ type: "pdf", period });
    await vi.waitFor(() => expect(info).toHaveBeenCalledWith("Open the saved HTML in a browser and use Print / PDF."));
    expect(saveDialog.mock.calls.at(-1)?.[0]?.defaultUri?.fsPath).toContain(directory);
    const savedCount = saved.size;
    let cancelPicker!: () => void;
    const cancelledPick = vi.fn(() => new Promise<undefined>((resolve) => {cancelPicker = () => resolve(undefined);}));
    saveDialog.mockImplementationOnce(cancelledPick);
    receive?.({ type: "csv", period });
    await vi.waitFor(() => expect(cancelledPick).toHaveBeenCalledOnce());
    const dialogs = saveDialog.mock.calls.length;
    receive?.({ type: "csv", period });
    cancelPicker();
    await cancelledPick.mock.results[0]!.value;
    await Promise.resolve();
    expect(saveDialog).toHaveBeenCalledTimes(dialogs);
    expect(saved.size).toBe(savedCount);
    const failedPick = vi.fn(async () => {throw new Error("Save dialog unavailable");});
    saveDialog.mockImplementationOnce(failedPick);
    receive?.({ type: "html", period });
    await vi.waitFor(() => expect(confirm).toHaveBeenCalledWith("Test Insights could not save the report."));

    chooseCleanup("older");
    dateDialog.mockResolvedValueOnce("1900-01-01");
    receive?.({ type: "cleanup" });
    await vi.waitFor(() => expect(info).toHaveBeenCalledWith("No recorded runs match the cleanup selection."));
    cleanup.mockResolvedValueOnce(undefined);
    receive?.({ type: "cleanup" });
    await vi.waitFor(() => expect(cleanup).toHaveBeenCalledTimes(6));
    chooseCleanup("all");
    confirm.mockResolvedValueOnce("Delete history" as unknown as vscode.MessageItem);
    receive?.({ type: "cleanup" });
    await vi.waitFor(async () => expect(await fs.readdir(files)).toHaveLength(0));
    receive?.({ type: "cleanup" });
    await vi.waitFor(() => expect(info).toHaveBeenCalledWith("There are no Test Insights runs to delete."));
  } finally {
    dom?.window.close();
    await view?.dispose();
    defects.dispose();
    catalog.mockRestore();
    vscode.workspace.fs.writeFile = oldWrite;
    folders.workspaceFolders = originalFolders;
    saveDialog.mockRestore();
    confirm.mockRestore();
    cleanup.mockRestore();
    external.mockRestore();
    dateDialog.mockRestore();
    info.mockRestore();
    configuration.mockRestore();
    create.mockRestore();
    await fs.rm(directory, { recursive: true, force: true });
  }
});

it.skipIf(process.env["SPECWRIGHT_BROWSER_LAYOUT_ACCEPTANCE"] !== "1")("keeps imported run labels apart on screen and in print", async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "specwright-insights-chart-"));
  const history = new TestInsightsHistory(directory, () => 0, vi.fn());
  const first = Date.now() - 26 * DAY_MS;
  try {
    const reports = await Promise.all(Array.from({ length: 26 }, async (_, index) => {
      const file = path.join(directory, `run-${index + 1}.json`);
      const skipped = index === 14 || index === 22;
      const varied = index === 16;
      const elapsed = index === 0 ? 1_484_580_000 : index === 15 ? 360_000 : varied ? 300_000 : 45_000;
      const specs = Array.from({ length: varied ? 6 : 1 }, (_, caseIndex) => {
        const status = skipped ? "skipped" : caseIndex === 5 ? "passed" : "failed";
        return { title: caseIndex === 0 ? `Checkout case ${index + 1}` : `Companion case ${caseIndex}`,
          file: "checkout.spec.ts", line: caseIndex + 1,
          tests: [{ expectedStatus: "passed", results: [{ status, duration: skipped ? 0 : 500 }] }],
        };
      });
      const payload = {
        config: { rootDir: directory, projects: [] }, errors: [],
        stats: {
          startTime: new Date(first + index * DAY_MS).toISOString(), duration: elapsed,
          expected: varied ? 1 : 0, unexpected: skipped ? 0 : varied ? 5 : 1, flaky: 0, skipped: skipped ? 1 : 0,
        },
        suites: [{ title: "Checkout", specs }],
      };
      await fs.writeFile(file, JSON.stringify(payload));
      return { uri: vscode.Uri.file(file) };
    }));
    expect((await importReportFiles(history, reports)).summary).toBe("Imported 26 reports with 31 results");
    const bundle = await browserClientCode("test-insights");
    const { withLayoutPage } = await import("./helpers/workspace-layout.mjs");
    await withLayoutPage(async (page) => {
      const checkLabels = async (count: number, printing: boolean): Promise<void> => {
        for (const id of ["outcomes", "times"]) {
          const plot = page.locator(`#${id}`);
          expect(await plot.locator("button").count()).toBe(count);
          expect(await plot.locator(".point").count()).toBe(id === "outcomes" && count === 25 ? 23 : count);
          const { labels, bounds, coveredPoints } = await plot.evaluate((element, print) => {
            const scroller = element.parentElement!;
            const frame = (print ? scroller.closest(".chart")! : scroller).getBoundingClientRect();
            const left = frame.left - (print ? 0 : scroller.scrollLeft);
            const top = frame.top - (print ? 0 : scroller.scrollTop);
            const bounds = { left, top, right: left + (print ? frame.width : scroller.scrollWidth),
              bottom: top + (print ? frame.height : scroller.scrollHeight) };
            const labelNodes = [...element.querySelectorAll("button :is(b,small,.missing-value),.rule span")];
            const labels = labelNodes.flatMap((node) => {
              const text = document.createRange();
              text.selectNodeContents(node);
              return [...text.getClientRects()].map(({ left, top, right, bottom }) => ({ label: node.textContent, left, top, right, bottom }));
            });
            const coveredPoints = [...element.querySelectorAll(".point")].flatMap((point) => {
              const marker = point.getBoundingClientRect();
              return labelNodes.filter((node) => {
                const label = node.getBoundingClientRect();
                return Math.min(marker.right, label.right) - Math.max(marker.left, label.left) > .5 &&
                  Math.min(marker.bottom, label.bottom) - Math.max(marker.top, label.top) > .5;
              }).map((node) => [point.closest("button")?.dataset["index"], node.textContent]);
            });
            return { labels, bounds, coveredPoints };
          }, printing);
          const overlaps = labels.flatMap((a, index) => labels.slice(index + 1)
            .filter((b) => Math.min(a.right, b.right) - Math.max(a.left, b.left) > .5 &&
              Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top) > .5)
            .map((b) => [a.label, b.label]));
          const layout = printing ? "print" : `${page.viewportSize()?.width}px`;
          expect(coveredPoints, `${id} covered points with ${count} runs in ${layout}`).toEqual([]);
          expect(overlaps, `${id} with ${count} runs in ${layout}`).toEqual([]);
          expect(labels.filter(({ left, top, right, bottom }) => left < bounds.left - .5 || top < bounds.top - .5 ||
            right > bounds.right + .5 || bottom > bounds.bottom + .5), `${id} clipped labels with ${count} runs in ${layout}`).toEqual([]);
          const sampled = printing ? Math.min(count, 4) : count;
          expect(labels).toHaveLength(3 + 2 * sampled);
        }
      };
      for (const count of [1, 12, 25]) {
        const period = count === 1 ? { from: utcDay(first), through: utcDay(first) }
          : { from: utcDay(first + DAY_MS), through: utcDay(first + count * DAY_MS) };
        const runs = await history.report(period);
        expect(runs).toHaveLength(count);
        const saved = path.join(directory, `chart-${count}.html`);
        await fs.writeFile(saved, renderTestInsightsDocument("chart-layout", { bundle, period, runs, notice: "", selected: runs.at(-1)!.id }));
        await page.emulateMedia({ media: "screen" });
        await page.goto(pathToFileURL(saved).href);
        const selected = count === 1 ? 1 : count + 1;
        expect(await page.locator("#cases").textContent()).toContain(`Checkout case ${selected}`);
        for (const width of [571, 915, 327]) {
          await page.setViewportSize({ width, height: 758 });
          await checkLabels(count, false);
          expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);
        }
        if (count === 25) {
          const chart = page.locator("#outcomes");
          const last = chart.locator("button").last();
          await last.focus();
          expect(await chart.evaluate((node) => node.parentElement!.scrollLeft)).toBeGreaterThan(0);
          await last.press("Shift+Tab");
          const previous = chart.locator("button").nth(count - 2);
          expect(await previous.evaluate((node) => node === document.activeElement)).toBe(true);
          await previous.press("Enter");
          expect(await previous.getAttribute("aria-pressed")).toBe("true");
          expect(await page.locator("#cases").textContent()).toContain("Checkout case 25");
          await checkLabels(count, false);
        }
        await page.setViewportSize({ width: 726, height: 1123 });
        await page.emulateMedia({ media: "print" });
        await checkLabels(count, true);
        expect(await page.locator("#print-chart-note").isVisible()).toBe(count > 4);
        expect(await page.locator("#printCases").textContent()).toContain(`Checkout case ${count === 25 ? 25 : selected}`);
        if (count === 25) {expect((await page.pdf({ preferCSSPageSize: true })).subarray(0, 4).toString()).toBe("%PDF");}
      }
    });
  } finally {
    await history.dispose();
    await fs.rm(directory, { recursive: true, force: true });
  }
});

it("isolates observers and preserves retained, incomplete, cancelled and unrelated history", async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "specwright-test-insights-history-"));
  let clock = Date.parse("2026-12-23");
  let tick = 0;
  let retention = 0;
  const errors = vi.fn();
  const history = new TestInsightsHistory(directory, () => retention, errors, () => clock);
  try {
    const capture = captureTestInsights(history, () => "Development", () => clock, () => tick);
    const failure = new Error("Injected Defects observer failure");
    const isolated = observeRunCaptures(logger, { broken: {
      begin: () => {throw failure;},
      addShard: async () => {throw failure;},
      seal: async () => {throw failure;},
    }, capture });
    const store = new RunArtifactStore(state(), logger, isolated);
    const record = async (details: ReturnType<typeof playwrightResults>, state: "partial" | "complete" | "cancelled") => {
      const handle = store.beginBatch({ kind: "suite" });
      await store.contributeShard(handle, { workingDir: directory, workspaceRoot: directory,
        command: "excluded", success: false, exitCode: 1, details });
      tick += 1000;
      return store.sealBatch(handle, state)!.id;
    };
    clock -= 50 * DAY_MS;
    const oldId = await record(playwrightResults(directory, 1), "complete");
    clock += 50 * DAY_MS;
    const partialId = await record([{ ...playwrightResults(directory, 1)[0]!, finalAttempt: false }], "partial");
    const cancelledId = await record([], "cancelled");
    const missingId = await record([], "partial");
    await fs.writeFile(path.join(directory, "unrelated.json"), "keep");
    expect((await history.catalog()).map(({ id }) => id)).toEqual(expect.arrayContaining([oldId, partialId, cancelledId, missingId]));
    retention = 30;
    await history.prune();
    const period = { from: utcDay(clock), through: utcDay(clock) };
    expect(await history.report(period)).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: partialId, elapsedMs: 1000, state: "partial", results: [expect.objectContaining({ status: "I" })] }),
      expect.objectContaining({ id: cancelledId, state: "cancelled", results: [] }),
      expect.objectContaining({ id: missingId, state: "missing", results: [] }),
    ]));
    expect(await fs.readFile(path.join(directory, "unrelated.json"), "utf8")).toBe("keep");
    expect((await fs.readdir(directory))).not.toContain(`${oldId}.json`);
    expect(errors).not.toHaveBeenCalled();
    expect(await fs.readFile(path.join(directory, `${partialId}.json`), "utf8")).not.toContain("excluded");
    await expect(history.report({ from: "2026-11-15", through: "2026-12-23" })).rejects.toThrow(/30 days/);
    await fs.writeFile(path.join(directory, `${partialId}.json`), "corrupt");
    await expect(history.catalog()).resolves.toHaveLength(2);
    expect(history.notice).toContain("could not be read");
    const snapshot = await history.cleanupSnapshot();
    const missing = snapshot.entries.find(({ summary }) => summary.id === missingId)!;
    await history.remove([{ ...missing.file, name: "../unrelated.json" }, missing.file]);
    expect(await fs.readFile(path.join(directory, "unrelated.json"), "utf8")).toBe("keep");
    await expect(history.catalog()).resolves.toHaveLength(1);
  } finally {
    await history.dispose();
    await fs.rm(directory, { recursive: true, force: true });
  }
});

it("discards invalidated capture results while retaining the original timing and source scan", async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "specwright-invalidated-capture-"));
  const startedAt = Date.parse("2026-12-23T10:00:00Z");
  let clock = startedAt;
  let tick = 100;
  const history = new TestInsightsHistory(directory, () => 0, vi.fn(), () => clock);
  const cases = vi.fn((_signal: AbortSignal) => Promise.resolve(undefined));
  const defects = new DefectHistory(state(), FeatureParser.create(), undefined, { suite: () => "checkout", cases });
  const capture = observeRunCaptures(logger, {
    defects,
    insights: captureTestInsights(history, () => "Development", () => clock, () => tick),
  });
  const store = new RunArtifactStore(state(), logger, capture);
  try {
    const handle = store.beginBatch({ kind: "suite" });
    await store.contributeShard(handle, {
      workingDir: directory, workspaceRoot: directory, command: "playwright test", success: false, exitCode: 1,
      details: [{ featurePath: path.join(directory, "checkout.feature"), lineNumber: 3,
        scenarioName: "Checkout", status: "failed", errorMessage: "Old checkout failure" }],
    });
    clock += 2500;
    tick += 2500;
    const artifact = store.sealBatch(handle, "partial", undefined, true);
    expect(artifact).toMatchObject({ state: "partial", results: [] });
    const today = utcDay(clock);
    expect(await history.report({ from: today, through: today })).toMatchObject([
      { id: artifact?.id, startedAt, elapsedMs: 2500, state: "missing", count: 0, results: [] },
    ]);
    await defects.ready();
    expect(defects.list()).toMatchObject([{ id: artifact?.id, status: "partial", count: 0, omitted: 0, failures: [] }]);
    expect(cases).toHaveBeenCalledTimes(1);
    expect(cases.mock.calls[0]?.[0].aborted).toBe(true);
  } finally {
    defects.dispose();
    await history.dispose();
    await fs.rm(directory, { recursive: true, force: true });
  }
});

it("keeps invalid dates, empty history and oversized ranges safe in exported HTML", async () => {
  const period = { from: "2026-12-20", through: "2026-12-23" };
  const bundle = await browserClientCode("test-insights");
  const run: InsightReportRun = { id: "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee", startedAt: Date.parse(period.through),
    elapsedMs: 51000, title: "Checkout", state: "complete", count: 50_001, results: [] };
  for (const [runs, expected] of [[[], /No runs/], [[run], /50,001 results exceed/]] as const) {
    const html = renderTestInsightsDocument("test-nonce", { bundle, runs, period, notice: "" });
    const dom = new JSDOM(html, { runScripts: "outside-only" });
    try {
      dom.window["TextDecoder"] = TextDecoder;
      dom.window.eval(bundle);
      expect(dom.window.document.querySelector("#message")!.textContent).toMatch(expected);
      expect(dom.window.document.querySelector<HTMLButtonElement>("#csv")!.disabled).toBe(true);
      const from = dom.window.document.querySelector<HTMLInputElement>("#from")!;
      from.value = "";
      from.dispatchEvent(new dom.window.Event("input"));
      expect(dom.window.document.querySelector("#message")!.textContent).toMatch(/Choose both dates/);
    } finally {dom.window.close();}
  }
});

it("refuses an oversized report and full storage without overwriting existing summaries", async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "specwright-test-insights-capacity-"));
  const failures = vi.fn();
  const history = new TestInsightsHistory(directory, () => 0, failures);
  const startedAt = Date.now();
  const result: InsightResult = { id: "case", name: "Checkout", source: "", context: "", project: "", environment: "",
    status: "P", durationMs: null, attempts: null };
  const run = (count: number): InsightReportRun => ({
    id: randomUUID(), startedAt, elapsedMs: 50, title: "Checkout", state: "complete", count,
    results: Array.from({ length: count }, (_, i) => ({ ...result, id: String(i) })),
  });
  try {
    const first = run(25_000), second = run(25_001);
    await history.record(first);
    await history.record(second);
    const day = utcDay(startedAt);
    await expect(history.report({ from: day, through: day })).rejects.toThrow(/50,001 results exceed/);
    const single = await history.report({ from: day, through: day, runId: second.id });
    expect(single.map(r => r.id)).toEqual([second.id]);
    expect(single[0]?.results).toHaveLength(25_001);
    const oversized = path.join(directory, `${randomUUID()}.json`);
    await fs.writeFile(oversized, "");
    await fs.truncate(oversized, 64 * 1024 * 1024);
    await history.record(run(1));
    expect(failures).toHaveBeenCalledWith(expect.stringContaining("storage limit"), undefined);
    expect(await fs.readdir(directory)).toEqual(expect.arrayContaining([`${first.id}.json`, `${second.id}.json`]));
    expect((await fs.readdir(directory)).length).toBe(3);
  } finally {
    await history.dispose();
    await expect(history.catalog()).rejects.toThrow("closed");
    await fs.rm(directory, { recursive: true, force: true });
  }
});

it("keeps no-workspace and storage failure isolated from recording a run", async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "specwright-test-insights-unavailable-"));
  const failed = vi.fn();
  const absent = new TestInsightsHistory(undefined, () => 0, failed);
  const invalidPath = path.join(directory, "file-as-folder");
  await fs.writeFile(invalidPath, "");
  const unusable = new TestInsightsHistory(invalidPath, () => 30, failed);
  const run: InsightReportRun = {
    id: randomUUID(), startedAt: Date.now(), elapsedMs: 1, title: "Checkout", state: "missing", count: 0, results: [],
  };
  try {
    await expect(absent.catalog()).resolves.toEqual([]);
    const day = utcDay(run.startedAt);
    await expect(absent.report({ from: day, through: day })).resolves.toEqual([]);
    expect(absent.notice).toContain("requires an open workspace");
    await absent.record(run);
    await expect(absent.remove([])).rejects.toThrow("Workspace storage is unavailable");
    await unusable.prune();
    await unusable.record(run);
    expect(failed.mock.calls.map(([message]) => message)).toEqual([
      "Test Insights could not save this run.",
      "Test Insights could not clean up expired history.",
      "Test Insights could not save this run.",
    ]);
    expect(await fs.readFile(invalidPath, "utf8")).toBe("");
  } finally {
    await Promise.all([absent.dispose(), unusable.dispose()]);
    await fs.rm(directory, { recursive: true, force: true });
  }
});

it("rejects malformed requests and calendar dates without accepting partial input", () => {
  const good = { from: "2026-12-01", through: "2026-12-30" };
  expect(periodError(good)).toBeUndefined();
  expect(periodError({ ...good, from: "2026-02-30" })).toMatch(/Choose both dates/);
  expect(periodError({ ...good, through: "2026-12-31" })).toMatch(/30 days/);
  expect(parseInsightsRequest({ type: "cleanup", id: 123 })).toEqual({ type: "cleanup" });
  expect(parseInsightsRequest({ type: "copyImportCommand", text: "untrusted" })).toEqual({ type: "copyImportCommand" });
  const request = { type: "report", period: { ...good, runId: "1".repeat(36) }, selected: "2".repeat(36) };
  expect(parseInsightsRequest(request)).toEqual(request);
  expect(parseInsightsRequest({ ...request, selected: "2".repeat(37) })).toEqual({ type: "report", period: request.period });
  expect(parseInsightsRequest({ ...request, selected: "" })).toEqual({ type: "report", period: request.period });
  expect(parseInsightsRequest({ ...request, period: { ...good, runId: "" } })).toBeUndefined();
  expect(parseInsightsRequest({ ...request, period: { ...good, runId: "1".repeat(37) } })).toBeUndefined();
  for (const request of [null, 3, {}, { type: "unknown" }, { type: "report" }, { type: "csv", period: null },
    { type: "report", period: { from: 2, through: "" } }, { type: "html", period: { from: "", through: 2 } }]) {
    expect(parseInsightsRequest(request)).toBeUndefined();
  }
});

it("shows missing history separately from skips and keeps long-range navigation bounded", async () => {
  const period = { from: "2026-12-17", through: "2026-12-23" };
  const bundle = await browserClientCode("test-insights");
  const row: InsightResult = { id: "repeat", name: "Repeat purchase", source: "", context: "", project: "", environment: "",
    status: "P", durationMs: 5, attempts: 1 };
  const statuses = ["P", "P", "P", "F", "F", "P", "P", "F", "I", "U", "S", "T", "R"] as const;
  const runs: InsightReportRun[] = Array.from({ length: 25 }, (_, i) => {
    const status = statuses[i];
    const results = i === 10
      ? [{ ...row, id: "different", name: "Another project", status: "S" as const }]
      : [{ ...row, status: status ?? "P", ...(i === 22 ? { name: "=HYPERLINK bad spreadsheet formula" } : {}) }];
    return { id: randomUUID(), startedAt: Date.parse("2026-12-23") + i * 1000, elapsedMs: i === 19 ? 0 : 200 - i,
      title: "Recorded checkout", state: i === 9 ? "cancelled" : i === 11 ? "partial" : "complete", results, count: results.length };
  });
  const html = renderTestInsightsDocument("test-nonce", { bundle, runs, period, notice: "" });
  const dom = new JSDOM(html, { pretendToBeVisual: true, runScripts: "outside-only" });
  try {
    dom.window["TextDecoder"] = TextDecoder;
    dom.window.HTMLElement.prototype.scrollIntoView = vi.fn();
    const document = dom.window.document;
    dom.window.eval(bundle);
    const find = <T extends HTMLElement = HTMLElement>(selector: string): T => document.querySelector<T>(selector)!;
    const select = (index: number): void => {
      const control = find<HTMLSelectElement>("#run-selection");
      control.value = String(index);
      control.dispatchEvent(new dom.window.Event("change"));
    };
    expect(find("#coverage").textContent).toContain("2 runs have incomplete");
    expect(document.querySelectorAll("#cases .history button")).toHaveLength(20);
    expect(document.querySelectorAll("#times button")).toHaveLength(25);
    expect(find("#cases td:nth-child(2)").textContent).toBe("N/A");
    for (const [run, expected] of [[1, "Passing"], [3, "New failure"], [4, "Recurring failure"],
      [5, "Passing again"], [7, "Intermittent"], [8, "Interrupted"], [9, "Unavailable"], [10, "Skipped"], [12, "Needed retry"]] as const) {
      select(run);
      expect(find("#cases tr").textContent).toContain(expected);
    }
    select(0);
    const missing = find<HTMLButtonElement>('#cases .history button[data-index="10"]');
    expect(missing.textContent).toBe("–");
    expect(missing.title).toContain("No recorded result");
    missing.click();
    expect(document.activeElement?.id).toBe("run-selection");
    expect(find("#cases tr").textContent).toContain("Another project");
    find<HTMLSelectElement>("#period").value = "custom";
    find("#from").dispatchEvent(new dom.window.Event("input"));
    expect(find("#message").textContent).not.toContain("failed");
  } finally {dom.window.close();}
});

it("keeps ambiguous, unavailable and timed-out captures distinct and bounds in-flight rows", async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "specwright-test-insights-context-"));
  const failure = vi.fn();
  const history = new TestInsightsHistory(directory, () => 0, failure);
  const capture = captureTestInsights(history, () => "Development");
  const start = Date.now();
  const detail = { scenarioName: "Checkout", status: "failed" as const, featurePath: directory + "/checkout.feature",
    lineNumber: 3, durationMs: 17, outcome: "timed-out" as const };
  const unavailable = parser.parse(JSON.stringify({ suites: [{ specs: [{ title: "Unknown result", tests: [{}] }] }] }))[0]!;
  const expectedTimeout = parser.parse(JSON.stringify({ suites: [{ specs: [{ title: "Expected timeout", tests: [{
    expectedStatus: "timedOut", results: [{ status: "timedOut", duration: 100 }],
  }] }] }] }))[0]!;
  const shard = { workingDir: directory, command: "", success: false, exitCode: 1, details: [
    detail, detail,
    { ...detail, scenarioName: "Different context", multipleProjects: true },
    { scenarioName: "Skipped", status: "skipped" as const, featurePath: directory, outlineName: "Checkout variants" },
    unavailable, expectedTimeout,
  ] };
  const artifact = { id: randomUUID(), createdAt: start, results: [], shards: [], preflight: [], state: "complete" as const,
    selection: { kind: "suite" as const } };
  try {
    await capture.addShard(1, shard);
    await capture.seal(1, artifact);
    capture.begin(2);
    await capture.addShard(1, shard);
    await capture.seal(1, artifact);
    await capture.addShard(2, shard);
    await capture.seal(2, artifact);
    const day = utcDay(start);
    const [recorded] = await history.report({ from: day, through: day });
    expect(recorded?.state).toBe("partial");
    expect(recorded?.results.map(({ status }) => status)).toEqual(["T", "T", "T", "S", "U", "P"]);
    expect(recorded?.results[3]?.name).toBe("Checkout variants / Skipped");
    expect(recorded?.results[3]?.attempts).toBe(0);
    expect(new Set(recorded?.results.map(({ id }) => id)).size).toBe(6);

    capture.begin(3);
    await capture.addShard(3, { ...shard, details: Array.from({ length: 50_001 }, () => detail) });
    await capture.addShard(3, shard);
    await capture.seal(3, { ...artifact, id: randomUUID() });
    expect(await history.catalog()).toHaveLength(1);
    expect(failure).toHaveBeenCalledWith(expect.stringContaining("exceeds the capture limit"), undefined);
    await expect(history.overview(3)).resolves.toMatchObject({ totals: undefined, notice: expect.stringContaining("capture limit") });
    await history.record({ ...recorded!, origin: "imported", id: randomUUID() });
    await history.prune();
    await expect(history.overview(3)).resolves.toMatchObject({ totals: undefined, notice: expect.stringContaining("capture limit") });
    capture.begin(4);
    await capture.addShard(4, shard);
    await capture.seal(4, { ...artifact, id: randomUUID() });
    await expect(history.overview(3)).resolves.toMatchObject({ totals: expect.any(Object), notice: "" });
  } finally {
    await history.dispose();
    await fs.rm(directory, { recursive: true, force: true });
  }
});

it("handles empty and unavailable reports without inventing chart outcomes or enabling empty exports", async () => {
  const bundle = await browserClientCode("test-insights");
  const dom = new JSDOM(renderTestInsightsDocument("test-nonce", { uri: "test-insights.js" }), { runScripts: "outside-only" });
  try {
    const { window } = dom;
    const request = vi.fn();
    Object.defineProperty(window, "acquireVsCodeApi", { value: () => ({ postMessage: request, getState: () => undefined, setState: () => undefined }) });
    window.eval(bundle);
    const post = (data: unknown): void => {window.dispatchEvent(new window.MessageEvent("message", { data }));};
    const document = window.document;
    const find = <T extends HTMLElement = HTMLElement>(selector: string): T => document.querySelector<T>(selector)!;
    const period = { from: "2026-12-17", through: "2026-12-23" };
    const missing: InsightReportRun = { id: randomUUID(), startedAt: Date.parse(period.through), elapsedMs: 12,
      title: "Missing checkout run", state: "missing", results: [], count: 0 };
    post({ type: "catalog", runs: [], notice: "Could not read workspace storage." });
    expect(find("#message").textContent).toContain("No reports yet");
    expect(find("#storage-notice").textContent).toBe("Could not read workspace storage.");
    find("#cleanup").click();
    expect(request).toHaveBeenLastCalledWith({ type: "cleanup" });
    const earlier = { ...missing, id: randomUUID(), startedAt: Date.parse(period.from) };
    post({ type: "catalog", runs: [earlier, missing], notice: "", selected: missing.id });
    for (const id of ["period", "from", "through"]) {
      expect(find<HTMLInputElement>(`#${id}`).disabled).toBe(false);
    }
    const periodSelect = find<HTMLSelectElement>("#period");
    periodSelect.value = "7";
    periodSelect.dispatchEvent(new window.Event("change"));
    expect(request).toHaveBeenLastCalledWith({ type: "report", period });
    post({ type: "catalog", runs: [missing], notice: "" });
    expect(request).toHaveBeenLastCalledWith({ type: "report", period });
    post({ type: "error", period, message: "A concurrent cleanup removed this report." });
    expect(find("#message").textContent).toContain("concurrent cleanup");
    post({ type: "report", period, runs: [], notice: "" });
    expect(find("#message").textContent).toContain("No runs in this period");
    post({ type: "report", period, runs: [missing], notice: "" });
    expect(find("#outcomes").textContent).toContain("No tests with a final executed result");
    expect(find("#details").textContent).toContain("Results unavailable");
    expect(find<HTMLButtonElement>("#html").disabled).toBe(true);
    expect(find("#frequent").textContent).toContain("No failures recorded");

    const oversized = { ...missing, id: randomUUID(), startedAt: Date.parse("2026-12-20"), count: 50_001 };
    post({ type: "catalog", runs: [oversized, missing], notice: "" });
    expect(find("#message").textContent).toMatch(/50,001 results exceed/);
    find("#resetPeriod").click();
    expect(find<HTMLSelectElement>("#period").value).toBe("1");

    const other = { ...missing, title: "Checkout second", id: randomUUID(), count: 26_000 };
    const largeCatalog = { type: "catalog", runs: [{ ...missing, count: 26_000 }, other], notice: "" };
    post(largeCatalog);
    const picker = find<HTMLSelectElement>("#single-run");
    expect(picker.textContent).toContain(other.title);
    if (process.env["SPECWRIGHT_BROWSER_LAYOUT_ACCEPTANCE"] === "1") {
      const { expectWorkspaceGutters, withLayoutPage } = await import("./helpers/workspace-layout.mjs");
      await withLayoutPage(async (page) => {
        await page.setContent(renderTestInsightsDocument("test-nonce", { uri: "test-insights.js" }));
        await page.evaluate(() => {
          Object.assign(window, { acquireVsCodeApi: () => ({ postMessage() {}, getState: () => undefined, setState() {} }) });
        });
        await page.evaluate(bundle);
        await page.evaluate((data) => window.dispatchEvent(new MessageEvent("message", { data })), largeCatalog);
        const select = page.getByRole("combobox", { name: "View one run" });
        await select.selectOption(other.id);
        expect(await select.locator("option:checked").textContent()).toContain(other.title);
        await expectWorkspaceGutters(page, ".workspace-header .workspace-wrap", "body > div.workspace-wrap");
      });
    }
    picker.value = other.id;
    picker.dispatchEvent(new window.Event("change"));
    const scope = { from: period.through, through: period.through, runId: other.id };
    expect(request).toHaveBeenLastCalledWith({ type: "report", period: scope });
    expect(parseInsightsRequest(request.mock.calls.at(-1)?.[0])).toEqual({ type: "report", period: scope });
    post({ type: "report", period: scope, runs: [{ ...other, state: "complete", count: 1,
      results: [{ name: "Checkout", id: "credit", source: "", context: "", project: "", environment: "", status: "P", attempts: 1, durationMs: 50 }] }], notice: "" });
    post({ type: "report", period: { ...scope, runId: missing.id }, runs: [], notice: "" });
    expect(find("#cases").textContent).toContain("Checkout");
    find("#csv").click();
    expect(request).toHaveBeenLastCalledWith({ type: "csv", period: scope, selected: other.id });
    find("#cleanup").click();
    expect(request).toHaveBeenLastCalledWith({ type: "cleanup", id: other.id });

    const jump = find<HTMLInputElement>(".pager input");
    jump.onkeydown?.(new window.KeyboardEvent("keydown", { key: "Enter" }));
    find<HTMLSelectElement>("#run-selection").value = "";
    find<HTMLSelectElement>("#run-selection").dispatchEvent(new window.Event("change"));
  } finally {dom.window.close();}
});

it("recovers only owned unavailable files and leaves changes after confirmation untouched", async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "specwright-test-insights-recovery-"));
  const history = new TestInsightsHistory(directory, () => 0, vi.fn());
  const damaged = `${randomUUID()}.json`;
  const stale = `.${randomUUID()}.tmp`;
  const active = `.${randomUUID()}.tmp`;
  const unrelated = "report.tmp";
  const anotherJson = "export.json";
  const old = new Date(Date.now() - 2 * 60 * 60 * 1000);
  try {
    await Promise.all([damaged, stale, active, unrelated, anotherJson].map((file) =>
      fs.writeFile(path.join(directory, file), "Original")));
    await fs.utimes(path.join(directory, stale), old, old);
    await fs.truncate(path.join(directory, unrelated), 65 * 1024 * 1024);
    const run: InsightReportRun = { id: randomUUID(), startedAt: Date.now(), elapsedMs: 10, state: "missing",
      count: 0, title: "No test results", results: [] };
    await history.record(run);
    await history.prune();
    const initial = await history.cleanupSnapshot();
    expect(initial.entries.map(({ summary }) => summary.id)).toEqual([run.id]);
    expect(initial.unavailable.map(({ name }) => name).sort()).toEqual([damaged, stale].sort());
    const damagedTarget = initial.unavailable.find(({ name }) => name === damaged)!;
    await fs.writeFile(path.join(directory, damaged), "Changed after cleanup selection");
    await history.remove(initial.unavailable);
    expect(await fs.readdir(directory)).toEqual(expect.arrayContaining([damaged, active, unrelated, anotherJson, `${run.id}.json`]));
    expect(await fs.readdir(directory)).not.toContain(stale);
    await history.remove([damagedTarget]);
    expect(await fs.readFile(path.join(directory, damaged), "utf8")).toBe("Changed after cleanup selection");
    await history.remove(initial.unavailable.filter(({ name }) => name === stale));
    const other = `${randomUUID()}.json`;
    await fs.writeFile(path.join(directory, other), "null");
    const missing = (await history.cleanupSnapshot()).unavailable.find(({ name }) => name === other)!;
    await fs.unlink(path.join(directory, other));
    await fs.mkdir(path.join(directory, other));
    await history.remove([missing]);
    expect((await fs.stat(path.join(directory, other))).isDirectory()).toBe(true);
    await fs.rmdir(path.join(directory, other));
    const retry = await history.cleanupSnapshot();
    await history.remove([...retry.entries.map(({ file }) => file), ...retry.unavailable]);
    expect((await fs.readdir(directory)).sort()).toEqual([active, unrelated, anotherJson].sort());
  } finally {
    await history.dispose();
    await fs.rm(directory, { recursive: true, force: true });
  }
});

it("prunes when the user changes retention or leaves the workspace open, and reports history read failures", async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "specwright-test-insights-lifecycle-"));
  const storage = path.join(directory, "test-insights", "v1");
  const oldRuns = [randomUUID(), randomUUID()];
  const calls: unknown[] = [];
  let globalValue = 0;
  const config = ExtensionConfig.create({
    inspect: () => ({ globalValue, workspaceValue: 1 }),
  } as unknown as vscode.WorkspaceConfiguration, false);
  const defects = new DefectHistory(state(), FeatureParser.create(logger));
  let configurationChanged: ((event: vscode.ConfigurationChangeEvent) => unknown) | undefined;
  const settings = vi.spyOn(vscode.workspace, "onDidChangeConfiguration").mockImplementation((callback) => {
    configurationChanged = callback;
    return { dispose: () => undefined };
  });
  const change = (section: string): void => {
    configurationChanged?.({ affectsConfiguration: (value) => value === section });
  };
  let receive: ((input: unknown) => void) | undefined;
  let onDispose: (() => void) | undefined;
  const window = vi.spyOn(vscode.window, "createWebviewPanel").mockReturnValue({
    webview: {
      html: "",
      asWebviewUri: (uri: vscode.Uri) => uri,
      onDidReceiveMessage: (listener: (input: unknown) => void) => {receive = listener; return { dispose: () => undefined };},
      postMessage: async (message: unknown) => {calls.push(message); return true;},
    },
    dispose: () => onDispose?.(),
    onDidDispose: (listener: () => void) => {onDispose = listener; return { dispose: () => undefined };},
  } as unknown as vscode.WebviewPanel);
  const warning = vi.spyOn(vscode.window, "showWarningMessage");
  const quickPick = vi.spyOn(vscode.window, "showQuickPick");
  const saveDialog = vi.spyOn(vscode.window, "showSaveDialog");
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  let view: TestInsights | undefined;
  try {
    await fs.mkdir(storage, { recursive: true });
    const write = (id: string) => fs.writeFile(path.join(storage, `${id}.json`), JSON.stringify({
      id, startedAt: Date.now() - 14 * DAY_MS, elapsedMs: 0, state: "missing", results: [], title: "Archived", count: 0,
    }));
    await write(oldRuns[0]!);
    const context = { storageUri: vscode.Uri.file(directory), extensionUri: vscode.Uri.file(directory) } as vscode.ExtensionContext;
    view = new TestInsights(context, config, defects, logger, () => "");
    view.open();
    receive?.(undefined);
    receive?.({ type: "ready" });
    await vi.waitFor(() => expect(calls).toContainEqual(expect.objectContaining({
      type: "catalog", runs: [expect.objectContaining({ id: oldRuns[0] })],
    })));
    change("playwrightBddRunner.unrelated");
    expect(await fs.readdir(storage)).toEqual([`${oldRuns[0]!}.json`]);
    globalValue = 1;
    change("playwrightBddRunner.testInsights.retentionDays");
    await vi.waitFor(async () => expect(await fs.readdir(storage)).toEqual([]));
    await write(oldRuns[1]!);
    vi.advanceTimersByTime(60 * 60 * 1000);
    await vi.waitFor(async () => expect(await fs.readdir(storage)).toEqual([]));
    await view.dispose();
    await view.dispose();

    await fs.rmdir(storage);
    await fs.writeFile(storage, "not a directory");
    view = new TestInsights(context, config, defects, logger, () => "");
    view.open();
    receive?.({ type: "ready" });
    await vi.waitFor(() => expect(calls).toContainEqual(expect.objectContaining({
      type: "catalog", runs: [], notice: "Test Insights could not read workspace history.",
    })));
    expect(warning).toHaveBeenCalledWith("Test Insights could not read workspace history.");
    receive?.({ type: "cleanup" });
    await vi.waitFor(() => expect(warning).toHaveBeenCalledWith("Test Insights could not clean up history."));
    expect(await fs.readFile(storage, "utf8")).toBe("not a directory");
    const priorPanel = receive;
    await view.dispose();

    const noFolder = { extensionUri: vscode.Uri.file(directory) } as vscode.ExtensionContext;
    view = new TestInsights(noFolder, config, defects, logger, () => "");
    view.open();
    priorPanel?.({ type: "ready" });
    receive?.({ type: "ready" });
    await vi.waitFor(() => expect(calls).toContainEqual(expect.objectContaining({
      type: "catalog", runs: [], notice: "Test Insights history requires an open workspace.",
    })));
    const day = utcDay(Date.now());
    receive?.({ type: "html", period: { from: day, through: day } });
    expect(saveDialog).not.toHaveBeenCalled();
    await view.dispose();

    await fs.unlink(storage);
    await fs.mkdir(storage);
    for (const id of oldRuns) {await fs.writeFile(path.join(storage, `${id}.json`), "corrupt");}
    view = new TestInsights(context, config, defects, logger, () => "");
    view.open();
    quickPick.mockImplementationOnce(async (items: any) => {
      expect(items).toEqual([expect.objectContaining({ label: "All recorded runs…", description: "0 runs · 2 unavailable files" })]);
      return items[0];
    });
    warning.mockResolvedValueOnce("Delete history" as unknown as vscode.MessageItem);
    receive?.({ type: "cleanup" });
    await vi.waitFor(async () => expect(await fs.readdir(storage)).toEqual([]));
    expect(warning).toHaveBeenCalledWith("Permanently delete 0 runs and 2 unavailable files from Test Insights?",
      { modal: true }, "Delete history");
  } finally {
    await view?.dispose();
    vi.useRealTimers();
    defects.dispose();
    window.mockRestore();
    warning.mockRestore();
    quickPick.mockRestore();
    saveDialog.mockRestore();
    settings.mockRestore();
    await fs.rm(directory, { recursive: true, force: true });
  }
});

it("associates a validated bug only with a unique matching failure and never exports the match token", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "specwright-test-insights-jira-"));
  const history = new TestInsightsHistory(root, () => 0, vi.fn());
  const capture = captureTestInsights(history, () => "");
  const artifact = { id: randomUUID(), createdAt: Date.now(), results: [], shards: [], preflight: [],
    state: "complete" as const, selection: { kind: "suite" as const } };
  const file = path.join(root, "checkout.feature");
  const failure: CapturedFailure = { id: "failure", sourceRoot: root, source: "checkout.feature", sourceLine: 5,
    name: "Visa timeout", attempt: 1, outcome: "timed-out", error: "timed out", steps: [], evidence: [],
    report: { site: "checkout.atlassian.net", kind: "created", key: "CHECKOUT-104" } };
  try {
    const outside = path.join(path.dirname(root), "other.config.ts");
    const details = parser.parse(JSON.stringify({ config: { configFile: outside }, suites: [{ specs: [
      { title: "Visa timeout", tests: [{ annotations: [{ type: `${file}:5` }], results: [{ status: "timedOut", duration: 30000 }] }] },
      { title: "Other root", tests: [{ annotations: [{ type: `${path.join(path.dirname(root), "other.feature")}:8` }],
        results: [{ status: "passed", duration: 17 }] }] },
    ] }] }));
    capture.begin(1);
    await capture.addShard(1, { workingDir: root, workspaceRoot: root, command: "", success: false, exitCode: 1, details });
    await capture.seal(1, artifact);
    const day = utcDay(artifact.createdAt);
    const runs = await history.report({ from: day, through: day });
    const defects = (failures: CapturedFailure[]) => [{ id: artifact.id, createdAt: artifact.createdAt, count: 2, name: "Checkout",
      omitted: 0, status: "failed" as const, pinned: false, failures }];
    const rows = (failures: CapturedFailure[]) => attachKnownBugs(runs, defects(failures))[0]!.results;
    expect(rows([failure])[0]).toMatchObject({ bug: "CHECKOUT-104", status: "T", source: "checkout.feature:5" });
    expect(rows([failure])[1]).toMatchObject({ source: "other.feature", project: "" });
    expect(JSON.stringify(rows([failure]))).not.toContain("defectMatch");
    expect(JSON.stringify(rows([failure]))).not.toContain(path.dirname(root));
    const withFormula = { ...runs[0]!, results: [{ ...rows([failure])[0]!, name: "=untrusted filename" }] };
    expect(insightsCsv([withFormula])).toMatch(/"'=untrusted filename"/);
    expect(attachKnownBugs(runs, [])[0]?.results[0]?.bug).toBeUndefined();
    expect(rows([{ ...failure, sourceRoot: undefined }])[0]?.bug).toBeUndefined();
    expect(rows([failure, { ...failure, id: "other" }])[0]?.bug).toBeUndefined();
    expect(rows([{ ...failure, report: { kind: "creating", site: "checkout.atlassian.net", key: "CHECKOUT-104" } }])[0]?.bug).toBeUndefined();
    const linked = (key: string) => rows([{ ...failure, report: { kind: "linked", site: "checkout.atlassian.net", key } }])[0]?.bug;
    const bounded = `${"A".repeat(64)}-${"1".repeat(19)}`;
    expect(linked(bounded)).toBe(bounded);
    for (const key of ["invalid", "team-shop-104", " TEAM-SHOP-104", `${"A".repeat(65)}-1`, `TEAM-SHOP-${"1".repeat(20)}`]) {
      expect(linked(key)).toBeUndefined();
    }
  } finally {
    await history.dispose();
    await fs.rm(root, { recursive: true, force: true });
  }
});
