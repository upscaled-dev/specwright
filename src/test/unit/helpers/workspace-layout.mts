import { chromium, type Page } from "playwright";
import { expect } from "vitest";

export async function withLayoutPage(check: (page: Page) => Promise<void>): Promise<void> {
  const browser = await chromium.launch(process.env["SPECWRIGHT_CHANNEL"] === "chrome" ? { channel: "chrome" } : {});
  try {
    await check(await browser.newPage({ viewport: { width: 327, height: 758 } }));
  } finally {
    await browser.close();
  }
}

export async function expectWorkspaceGutters(page: Page, ...selectors: string[]): Promise<void> {
  for (const [width, gutter] of [[327, 12], [600, 12], [601, 16], [1880, 16]] as const) {
    await page.setViewportSize({ width, height: 758 });
    const viewport = await page.evaluate(() => ({
      client: document.documentElement.clientWidth, scroll: document.documentElement.scrollWidth,
    }));
    expect(viewport.scroll, `page width at ${width}px`).toBe(viewport.client);
    for (const selector of selectors) {
      const edges = await page.locator(selector).evaluate((element) => {
        const { left, right } = element.getBoundingClientRect();
        const { paddingLeft, paddingRight } = getComputedStyle(element);
        return [left + parseFloat(paddingLeft), right - parseFloat(paddingRight)];
      });
      expect(edges, `${selector} content at ${width}px`).toEqual([gutter, viewport.client - gutter]);
    }
  }
}
