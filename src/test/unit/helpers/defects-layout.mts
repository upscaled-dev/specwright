import type { Page } from "playwright";
import { expect } from "vitest";
import { renderDefectsDocument } from "../../../defects/defects-document";
import { TRACKED_DEFECT_LIMIT } from "../../../defects/jira-defect-tracking";
import type { DefectsHostMessage } from "../../../webview/defects-protocol";
import { browserClientCode } from "./browser-client-bundle.mjs";
import { expectWorkspaceGutters, withLayoutPage } from "./workspace-layout.mjs";

// Run with SPECWRIGHT_BROWSER_DEFECTS_ACCEPTANCE=1 and optionally SPECWRIGHT_CHANNEL=chrome.
// Keep the recorded failure and expand the site name and issue list for the layout checks.
function stressLayout(message: DefectsHostMessage): DefectsHostMessage {
  if (message.type === "state") {return { ...message, site: "international-checkout-automation.atlassian.net" };}
  if (message.type !== "tracking" || !message.tracking?.issues.length) {return message;}
  const first = message.tracking.issues[0]!;
  const issues = Array.from({ length: TRACKED_DEFECT_LIMIT }, (_, index) => ({
    ...first, id: String(30500 + index), key: `SHOP-${305 + index}`,
  }));
  return { ...message, tracking: { ...message.tracking, issues } };
}

async function checkTabOrder(page: Page, width: number, height: number): Promise<void> {
  await page.setViewportSize({ width, height });
  await page.locator("#search").focus();
  const visited: string[] = [];
  const controls = await page.locator("button, input, select, textarea, [tabindex]").count();
  for (let i = 0; i < controls; i++) {
    await page.keyboard.press("Tab");
    const active = await page.evaluate(() => {
      const control = document.activeElement!;
      const rect = control.getBoundingClientRect();
      const hit = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
      return { name: control.id || control.getAttribute("aria-label") || control.className, visible: control.contains(hit) };
    });
    expect(active.visible, `Obscured focus at ${width}x${height} on ${active.name}`).toBe(true);
    visited.push(active.name);
    if (active.name === "copy") {break;}
  }
  expect(visited).toEqual(expect.arrayContaining(["new-bug", "link-mode", "summary", "Bold", "description", "copy"]));
}

export async function checkDefectsLayout(messages: readonly DefectsHostMessage[]): Promise<void> {
  await withLayoutPage(async (page) => {
    const script = await browserClientCode("defects");
    await page.route("https://defects.test/client.js", (route) => route.fulfill({ contentType: "text/javascript", body: script }));
    await page.evaluate(() => {
      Object.assign(window, { acquireVsCodeApi: () => ({ postMessage() {} }) });
    });
    await page.setContent(renderDefectsDocument("https://defects.test/client.js", "layout"));
    await page.evaluate((events) => {
      for (const data of events) {window.dispatchEvent(new MessageEvent("message", { data }));}
    }, messages.map(stressLayout));
    expect(await page.locator("#summary").inputValue()).toBe("Pay with Visa");
    expect(await page.locator("#connection").evaluate((button) =>
      button.getBoundingClientRect().right <= innerWidth && button.scrollWidth <= button.clientWidth
    )).toBe(true);
    await expectWorkspaceGutters(page, ".workspace-header .workspace-wrap", ".defects-toolbar-wrap", "#failed-view");
    await checkTabOrder(page, 327, 360);
    await checkTabOrder(page, 612, 448);
    await checkTabOrder(page, 851, 528);
    await checkTabOrder(page, 1152, 558);

    await page.setViewportSize({ width: 612, height: 758 });
    await page.emulateMedia({ forcedColors: "active" });
    const markers = () => page.locator("#defects-tabs button").evaluateAll((tabs) => tabs.map((tab) => {
      const style = getComputedStyle(tab);
      return [style.textDecorationLine, style.fontWeight, style.borderWidth, style.borderStyle];
    }));
    const [selected, idle] = await markers();
    expect(selected).not.toEqual(idle);
    await page.locator("#tracked-tab").click();
    expect(await markers()).toEqual([idle, selected]);
    const rows = page.locator("#tracked-list button");
    expect(await rows.count()).toBe(TRACKED_DEFECT_LIMIT);
    await rows.nth(1).press("Enter");
    expect(await page.locator("#tracked-open").textContent()).toBe("SHOP-306");
    expect(await page.locator("#tracked-details").evaluate((panel) => panel.contains(document.activeElement))).toBe(true);
    expect(await page.locator("#tracked-title").evaluate((node) => {
      const rect = node.getBoundingClientRect();
      return node.contains(document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2));
    })).toBe(true);
    await expectWorkspaceGutters(page, ".workspace-header .workspace-wrap", ".defects-toolbar-wrap", "#tracked-view");
  });
}
