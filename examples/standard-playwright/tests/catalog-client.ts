import type { APIRequestContext } from "@playwright/test";

export class CatalogClient {
  constructor(private readonly request: APIRequestContext) {}

  product() {
    return this.request.get("/catalog/product");
  }

  availability() {
    return this.request.get("/catalog/availability");
  }
}

export class ArchivedCatalogClient {
  constructor(private readonly request: APIRequestContext) {}

  product() {
    return this.request.get("/archive/product");
  }

  availability() {
    return this.request.get("/archive/availability");
  }
}
