import { describe, expect, it } from "vitest";
import { frameworkSourceInspector } from "../../framework-map/calls";
import type { LivePlaywrightGraph } from "../../webview/framework-map-protocol";

const base = 'import { test as base } from "@playwright/test";';
const checkout = 'test("Checkout", ({ request }) => request.post("/order"));';

async function inspect(source: string, providers: Record<string, string> = {}) {
  const graph: LivePlaywrightGraph = { scope: "playwright", nodes: [], edges: [], requestCallers: new Map() };
  const inspector = frameworkSourceInspector(async file => file === "checkout.spec.ts" ? source : providers[file]);
  const { rows } = await inspector.playwrightTests(graph, ["checkout.spec.ts"], new AbortController().signal);
  return { graph, reasons: rows.map(row => row.reason).join(" "), titles: graph.nodes.map(node => node.title) };
}

describe("offline Playwright fixture and hook attribution", () => {
  it("keeps the request link for static options and auto fixtures with literal values", async () => {
    const { graph, titles, reasons } = await inspect(`${base}
      const test = base.extend({
        options: [{ offsets: [-1, +2], enabled: true }, { option: true }],
        42: "value",
        async cart({ request }, use) { await use(await request.get("/cart")); },
        audit: [async ({ cart }, use) => { await use(cart); }, { auto: "all-hooks-included" }]
      });
      ${checkout}`);
    expect(reasons).toBe("");
    expect(titles).toEqual(expect.arrayContaining(["Checkout", "audit (auto)", "cart", "GET /cart", "POST /order"]));
    expect(graph.nodes.filter(node => node.type === "Fixture")).toHaveLength(2);
  });

  it.each([
    ['import "./global"; const test = base;', "imported setup"],
    ['import extra = require("@playwright/test"); const test = base;', "request fixture override"],
    ["const test = base; test.use(options);", "request fixture override"],
    ['const test = base.extend({ request: async ({}, use) => use(fake) });', "request fixture override"],
    ['import { other } from "./other"; other.beforeEach(setup); const test = base;', "request fixture override"],
  ])("keeps the test but withholds the network edge for %s", async (setup, warning) => {
    const { titles, reasons } = await inspect([base, setup, checkout].join("\n"));
    expect(reasons).toContain(warning);
    expect(titles).toContain("Checkout");
    expect(titles).not.toContain("POST /order");
  });

  it.each(["makeCart", "async ({ cart }, use) => use(cart)"])("shows an unread fixture for %s", async body => {
    const { graph, reasons, titles } = await inspect(`${base}
      const test = base.extend({ cart: ${body} });
      test("Checkout", ({ cart, request }) => request.post("/order"));`);
    expect(reasons).toContain("fixture body could not be verified");
    expect(graph.nodes.find(node => node.title === "cart")).toMatchObject({ callGaps: { uninspectedBodies: 1 } });
    expect(titles).not.toContain("POST /order");
  });

  it("keeps a provider hook from silently changing the meaning of a built-in request", async () => {
    const source = 'import { test } from "./fixtures";\n' + checkout;
    const fixture = base + "\nexport const test = base.extend({});";
    const clean = await inspect(source, { "fixtures.ts": fixture });
    expect(clean.titles).toContain("POST /order");
    const changed = await inspect(source, { "fixtures.ts": fixture + "\nbase.beforeEach(setup);" });
    expect(changed.titles).not.toContain("POST /order");
    expect(changed.reasons).toContain("fixture extension");
  });

  it.each([
    ["", "No supported literal test"],
    [checkout + " const test = base;", "shadowed or reassigned"],
    ['for (const card of cards) { base.beforeEach(() => {}); base("Pay", () => {}); }', "wrapper, hook"],
  ])("reports unsupported declarations without inventing a hook for %s", async (code, warning) => {
    const { reasons, graph } = await inspect([base, code].join("\n"));
    expect(reasons).toContain(warning);
    expect(graph.nodes.some(node => node.type === "Hook")).toBe(false);
  });

  it("bounds diagnostics and continues to map smaller files after missing and oversized sources", async () => {
    const graph: LivePlaywrightGraph = { scope: "playwright", nodes: [], edges: [], requestCallers: new Map() };
    const files = Array.from({ length: 26 }, (_, index) => `missing-${index}.spec.ts`);
    const inspector = frameworkSourceInspector(async file => {
      if (file === "large.spec.ts") {return " ".repeat(8 * 1024 * 1024 + 1);}
      if (file === "ok.spec.ts") {return [base, "const test = base;", checkout].join("\n");}
      return undefined;
    });
    const { rows, total } = await inspector.playwrightTests(graph, ["large.spec.ts", ...files, "ok.spec.ts"], new AbortController().signal);
    expect(total).toBe(27);
    expect(rows).toHaveLength(25);
    expect(rows[0]).toEqual({ file: "large.spec.ts", reason: "Code inspection limit reached." });
    expect(rows[1]).toEqual({ file: files[0], reason: "Source unavailable or scan limit reached." });
    expect(graph.nodes.map(node => node.title)).toEqual(["Checkout", "POST /order"]);
  });
});

describe("Playwright class and request links", () => {
  it.each([
    ["a static initializer", "static { install(this); }"],
    ["a replacement constructor", "constructor() { return anotherClient; }"],
    ["a decorated member", "@override read() {}"],
  ])("does not promise a method destination for %s", async (_name, member) => {
    const mapping = (body: string) => inspect(`${base}
      class Cart { ${body} pay() {} }
      base("Checkout", () => { const cart = new Cart(); cart.pay(); });`);
    expect((await mapping("")).titles).toContain("Cart.pay");
    expect((await mapping(member)).titles).toEqual(["Checkout", "Cart"]);
  });

  it("does not infer the request argument position after a spread", async () => {
    const read = (args: string) => inspect(`${base}
      class Cart {
        constructor(label: string, private request: APIRequestContext) {}
        pay() { return this.request.post("/pay"); }
      }
      base("Checkout", ({ request }) => { const cart = new Cart(${args}, request); cart.pay(); });`);
    expect((await read('"shop"')).titles).toContain("POST /pay");
    const spread = await read("...labels");
    expect(spread.titles).toContain("Cart.pay");
    expect(spread.titles).not.toContain("POST /pay");
  });

  it.each(["undefined", "createTest(base)", "base['extend']({})", "base.extend({}, options)", "later"])(
    "does not follow a relative provider through an unverified initializer %s", async initializer => {
      const result = await inspect('import { test } from "./fixtures";\n' + checkout, {
        "fixtures.ts": `${base}\nexport const test = ${initializer};\nconst later = base;`,
      });
      expect(result.titles).not.toContain("POST /order");
      expect(result.reasons).not.toBe("");
    },
  );
});
