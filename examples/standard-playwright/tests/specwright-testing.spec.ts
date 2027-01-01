import { expect, test } from "@playwright/test";

test("offers Run Playwright Test inline in Testing", () => {
  const { contributes } = require("../../../package.json");
  expect(contributes.commands).toContainEqual(expect.objectContaining({
    command: "playwrightBddRunner.runStandardPlaywrightTest",
    title: "Run Playwright Test",
    icon: "$(run)",
  }));
  expect(contributes.menus["testing/item/context"]).toContainEqual(expect.objectContaining({
    command: "playwrightBddRunner.runStandardPlaywrightTest",
    group: expect.stringMatching(/^inline(?:@\d+)?$/u),
    when: expect.stringContaining("controllerId == playwrightBddRunner.standardPlaywright"),
  }));
});

test("hides Run Playwright Test from the Command Palette", () => {
  const { contributes } = require("../../../package.json");
  expect(contributes.menus.commandPalette).toContainEqual({
    command: "playwrightBddRunner.runStandardPlaywrightTest",
    when: "false",
  });
});

test("adds an item to the cart", async ({ page }) => {
  await page.setContent(`
    <button type="button">Add item to cart</button>
    <p role="status">Cart is empty</p>
    <script>
      document.querySelector("button").addEventListener("click", () => {
        document.querySelector("[role=status]").textContent = "1 item in cart";
      });
    </script>
  `);

  const cart = page.getByRole("status");
  await expect(cart).toHaveText("Cart is empty");
  await page.getByRole("button", { name: "Add item to cart" }).click();
  await expect(cart).toHaveText("1 item in cart");
});
