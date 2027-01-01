import { once } from "node:events";
import { createServer } from "node:http";
import { test as base } from "@playwright/test";
import { CatalogClient } from "./catalog-client";

const responses = new Map([
  ["GET /catalog/ready", { ready: true }],
  ["GET /catalog/product", { name: "Desk lamp", status: "active" }],
  ["GET /catalog/availability", { inStock: true }],
  ["GET /archive/product", { name: "Desk lamp", status: "archived" }],
  ["GET /archive/availability", { inStock: false }],
]);

export const test = base.extend<{ catalog: Pick<CatalogClient, "product" | "availability"> }>({
  baseURL: async ({}, use) => {
    const server = createServer((request, response) => {
      const body = responses.get(`${request.method} ${request.url}`);
      response.writeHead(body ? 200 : 404, { "Content-Type": "application/json" });
      response.end(JSON.stringify(body ?? { error: "Unknown route" }));
    });

    await once(server.listen(0, "127.0.0.1"), "listening");
    try {
      const address = server.address();
      if (!address || typeof address === "string") {
        throw new Error("Could not bind the catalog server");
      }
      await use(`http://127.0.0.1:${address.port}`);
    } finally {
      await new Promise<void>((resolve, reject) => {
        server.close(error => error ? reject(error) : resolve());
        server.closeAllConnections();
      });
    }
  },

  catalog: async ({ request }, use) => {
    await use(new CatalogClient(request));
  },
});
