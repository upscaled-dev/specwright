import { randomUUID } from "node:crypto";
import { JSDOM } from "jsdom";
import { expect, it, vi } from "vitest";
import { parseImportedPlaywrightReport } from "../../test-insights/playwright-report-import";
import { renderTestInsightsDocument } from "../../test-insights/report-document";
import { PLAYWRIGHT_IMPORT_COMMAND, type InsightReportRun } from "../../webview/test-insights-protocol";
import { browserClientCode } from "./helpers/browser-client-bundle.mjs";

function run(origin: "imported" | "specwright" | undefined, startedAt: number): InsightReportRun {
  const results = [{ id: "checkout", name: "Checkout", source: "checkout.spec.ts:4", context: "Payment", project: "WebKit",
    environment: "CI", status: "P" as const, durationMs: 4, attempts: 1 }];
  return { id: randomUUID(), ...(origin ? { origin } : {}), title: "Playwright JSON report", startedAt, elapsedMs: 14, state: "complete", count: 1, results };
}

it("imports from the toolbar and selects the older imported run without retaining stale filters", async () => {
  const bundle = await browserClientCode("test-insights");
  const dom = new JSDOM(renderTestInsightsDocument("test-nonce", { uri: "test-insights.js" }), { pretendToBeVisual: true, runScripts: "outside-only" });
  try {
    const request = vi.fn();
    dom.window.HTMLElement.prototype.scrollIntoView = vi.fn();
    Object.defineProperty(dom.window, "acquireVsCodeApi", { value: () => ({ postMessage: request }) });
    dom.window.eval(bundle);
    const document = dom.window.document;
    const find = <T extends HTMLElement = HTMLElement>(selector: string): T => document.querySelector<T>(selector)!;
    const current = run(undefined, Date.parse("2026-12-23T03:00:00.000Z"));
    const imported = run("imported", Date.parse("2026-11-03T03:00:00.000Z"));
    const post = (data: unknown): void => {dom.window.dispatchEvent(new dom.window.MessageEvent("message", { data }));};
    post({ type: "catalog", runs: [current], notice: "" });
    post({ type: "report", period: { from: "2026-12-23", through: "2026-12-23" }, runs: [current], notice: "" });
    find<HTMLInputElement>("#query").value = "old filter";
    find<HTMLSelectElement>("#result").value = "F";
    find<HTMLButtonElement>("#import-help").click();
    expect(find("#import-requirements").hidden).toBe(false);
    find<HTMLButtonElement>("#import-help").click();
    find("#import").click();
    expect(request).toHaveBeenLastCalledWith({ type: "import" });
    post({ type: "catalog", runs: [imported, current], notice: "", selected: imported.id });
    expect(request).toHaveBeenLastCalledWith({ type: "report", period: { from: "2026-11-03", through: "2026-11-03" } });
    post({ type: "report", period: { from: "2026-11-03", through: "2026-11-03" }, runs: [imported], notice: "" });
    expect(find("#summary").textContent).toContain("Imported");
    expect(find<HTMLInputElement>("#query").value).toBe("");
    expect(find<HTMLSelectElement>("#result").value).toBe("");
    expect(document.activeElement?.id).toBe("run-selection");
  } finally {dom.window.close();}
});

it("explains JSON imports, copies only the host command, and keeps a valid sample available", async () => {
  const bundle = await browserClientCode("test-insights");
  const dom = new JSDOM(renderTestInsightsDocument("test-nonce", { uri: "test-insights.js" }), { pretendToBeVisual: true, runScripts: "outside-only" });
  try {
    const request = vi.fn();
    Object.defineProperty(dom.window, "acquireVsCodeApi", { value: () => ({ postMessage: request }) });
    dom.window.eval(bundle);
    const document = dom.window.document;
    const find = <T extends HTMLElement = HTMLElement>(selector: string): T => document.querySelector<T>(selector)!;
    const help = find<HTMLButtonElement>("#import-help");
    const dialog = find("#import-requirements");
    Object.defineProperties(dom.window, { innerWidth: { configurable: true, value: 600 }, innerHeight: { configurable: true, value: 400 } });
    vi.spyOn(help, "getBoundingClientRect").mockReturnValue({ right: 60, bottom: 40 } as DOMRect);
    const dialogBounds = vi.spyOn(dialog, "getBoundingClientRect").mockReturnValue({ width: 400, height: 300 } as DOMRect);
    help.click();
    expect(dialog.hidden).toBe(false);
    expect(dialog.style.left).toBe("14px");
    expect(dialog.style.top).toBe("48px");
    expect(dialog.textContent).toContain("UTF-8");
    expect(dialog.textContent).toContain("16 MiB");
    expect(dialog.textContent).toContain("50,000 results");
    expect(dialog.textContent).toContain("HTML, JUnit XML, and ZIP files are unsupported");
    expect(find("#import-command").textContent).toBe(PLAYWRIGHT_IMPORT_COMMAND);
    document.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    dialog.dispatchEvent(new dom.window.Event("pointerdown", { bubbles: true }));
    expect(dialog.hidden).toBe(false);
    const copy = find<HTMLButtonElement>("#copy-import-command");
    copy.click();
    expect(request).toHaveBeenLastCalledWith({ type: "copyImportCommand" });
    dom.window.dispatchEvent(new dom.window.MessageEvent("message", { data: { type: "copyImportCommand", copied: false } }));
    expect(find("#copy-import-feedback").textContent).toContain("copy manually");
    copy.click();
    dom.window.dispatchEvent(new dom.window.MessageEvent("message", { data: { type: "copyImportCommand", copied: true } }));
    expect(find("#copy-import-feedback").textContent).toContain("copied");
    const sample = find<HTMLButtonElement>("#import-sample");
    sample.click();
    expect(sample.textContent).toBe("Hide sample JSON");
    expect(parseImportedPlaywrightReport(JSON.parse(find("#import-sample-json").textContent!))).toMatchObject({ count: 1 });
    sample.click();
    expect(sample.textContent).toBe("View sample JSON");
    const placementsWhileOpen = dialogBounds.mock.calls.length;
    dom.window.dispatchEvent(new dom.window.Event("resize"));
    expect(dialogBounds.mock.calls.length).toBeGreaterThan(placementsWhileOpen);
    document.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    expect(dialog.hidden).toBe(true);
    expect(document.activeElement).toBe(help);
    document.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    const placementsWhileClosed = dialogBounds.mock.calls.length;
    dom.window.dispatchEvent(new dom.window.Event("resize"));
    expect(dialogBounds.mock.calls.length).toBe(placementsWhileClosed);
    document.body.dispatchEvent(new dom.window.Event("pointerdown", { bubbles: true }));
    help.click();
    expect(find("#copy-import-feedback").textContent).toBe("");
    help.querySelector("span")!.dispatchEvent(new dom.window.Event("pointerdown", { bubbles: true }));
    expect(dialog.hidden).toBe(false);
    document.body.dispatchEvent(new dom.window.Event("pointerdown", { bubbles: true }));
    expect(dialog.hidden).toBe(true);
  } finally {dom.window.close();}
});
