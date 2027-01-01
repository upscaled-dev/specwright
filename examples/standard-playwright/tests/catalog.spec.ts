import { expect } from "@playwright/test";
import { ArchivedCatalogClient } from "./catalog-client";
import { test as catalogTest } from "./catalog.fixtures";

const archiveTest = catalogTest.extend({
  catalog: async ({ request }, use) => {
    await use(new ArchivedCatalogClient(request));
  },
});

catalogTest.describe("Catalog", () => {
  catalogTest.beforeEach("Catalog is ready", async ({ request }) => {
    const response = await request.get("/catalog/ready");
    await expect(response).toBeOK();
    expect(await response.json()).toEqual({ ready: true });
  });

  catalogTest("reads a product", async ({ catalog }) => {
    const response = await catalog.product();
    await expect(response).toBeOK();
    expect(await response.json()).toEqual({ name: "Desk lamp", status: "active" });
  });

  catalogTest("checks product availability", async ({ catalog }) => {
    const response = await catalog.availability();
    await expect(response).toBeOK();
    expect(await response.json()).toEqual({ inStock: true });
  });
});

archiveTest.describe("Archived catalog", () => {
  archiveTest("reads an archived product", async ({ catalog }) => {
    const response = await catalog.product();
    await expect(response).toBeOK();
    expect(await response.json()).toEqual({ name: "Desk lamp", status: "archived" });

    const availability = await catalog.availability();
    await expect(availability).toBeOK();
    expect(await availability.json()).toEqual({ inStock: false });
  });
});
