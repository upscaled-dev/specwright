import { describe, expect, it } from "vitest";
import { MapBrowser } from "../../framework-map/browser";
import { redactFrameworkMapText } from "../../framework-map/presentation";
import { FrameworkRetrieval } from "../../framework-map/retrieval";
import { textIndexLimits, TitleSearch } from "../../framework-map/search";
import { serializeGraph } from "../../framework-map/storage";
import type { MapGraph, MapNode } from "../../webview/framework-map-protocol";

const node = (id: string, title: string, type: MapNode["type"] = "Scenario", line = 1, file = "features/pay.feature"): MapNode =>
  ({ id, title, type, line, file });
const graph = (nodes: MapNode[], pairs: [string, string][] = []): MapGraph => ({
  schemaVersion: 1, scope: "full", nodes, edges: pairs.map(([from, to]) => ({ from, to })),
});
const checkout = graph([
  node("web", "Web checkout"), node("app", "Mobile checkout"), node("a", "When I pay", "Step"),
  node("b", "When I pay", "Step"), node("def", "When I pay", "Step definition", 7, "steps.ts"),
  node("submit", "Cart.submitOrder", "Method", 4, "cart.ts"), node("api", "POST /payments", "API request", 5, "cart.ts"),
], [["web", "a"], ["app", "b"], ["a", "def"], ["b", "def"], ["def", "submit"], ["submit", "api"]]);

describe("offline title search", () => {
  it("ranks exact titles first, isolates source locations and preserves stable duplicate rows", () => {
    const nodes = [
      node("line", "Row Value 4995", "Example", 5000),
      node("other", "Row Value 5000 retry", "Example", 5005, "features/prepay.feature"),
      node("one", "Row Value 5000", "Example", 5005),
      node("two", "Row Value 5000", "Example", 5006),
      node("time", "Close at 12:30"),
    ];
    const browser = new MapBrowser(graph(nodes));
    const search = (query: string) => browser.search({ type: "search", query, filter: "scenarios", page: 0 }).rows.map((row) => row.id);
    expect(search(" ROW   VALUE 5000 ")).toEqual(["one", "two", "other"]);
    expect(search("pay.feature:5005")).toEqual(["one"]);
    expect(search("features\\pay.feature:5005")).toEqual(["one"]);
    expect(search(":5000")).toEqual(["line"]);
    expect(search("Close at 12:30")).toEqual(["time"]);
    expect(search("prepay.feature")).toEqual(["other"]);
    expect(search("val")).toHaveLength(4);
    expect(search("")).toEqual(nodes.map(({ id }) => id));
  });

  it("distinguishes full relative paths and titles ending in a time", () => {
    const nodes = [
      node("time", "Cutoff v1.2 at 12:30"),
      node("literal", "Check cart.ts:20"),
      node("one", "Pay", "Scenario", 2, "features/pay.feature"),
      node("two", "Pay", "Scenario", 2, "mobile/features/pay.feature"),
      node("three", "Pay", "Scenario", 2, "Features/Pay.feature"),
    ];
    const index = new TitleSearch(nodes);
    const ids = (query: string) => index.rank(query, nodes).map((hit) => hit.node.id);
    expect(ids("Cutoff v1.2 at 12:30")).toEqual(["time"]);
    expect(ids("Check cart.ts:20")).toEqual(["literal"]);
    expect(ids("features/pay.feature:2")).toEqual(["one"]);
    expect(ids("pay.feature:2")).toEqual(["one", "two"]);
    expect(ids("Pay.feature:2")).toEqual(["three"]);
  });

  it("uses the BM25 term frequency, rarity and length factors and splits method identifiers", () => {
    const nodes = [node("long", "Review a payment today"), node("short", "Review payment"), node("repeat", "Payment payment")];
    const ranked = new TitleSearch(nodes).rank("payment", nodes);
    expect(ranked.map(({ node }) => node.id)).toEqual(["repeat", "short", "long"]);
    const idf = Math.log(1 + 0.5 / 3.5);
    expect(ranked[0]?.score).toBeCloseTo(idf * (2 * 2.2) / (2 + 1.2 * (0.25 + 0.75 * 2 / (8 / 3))), 9);
    const engine = new FrameworkRetrieval(checkout);
    expect(engine.retrieve("submit order").results[0]?.node.id).toBe("submit");
    expect(engine.retrieve("Which checkout uses mobile?").results[0]?.node.id).toBe("app");
  });

  it("uses whole terms only when they appear in the selected search scope", () => {
    const scenario = node("scenario", "Submit order", "Scenario", 8);
    const method = node("method", "Form.submitOrder", "Method", 21, "form.ts");
    const other = node("other", "Submit refund");
    const browser = new MapBrowser(graph([scenario, method, other]));
    const search = (query: string, filter: "nodes" | "scenarios") =>
      browser.search({ type: "search", query, filter, page: 0 }).rows;
    expect(search("submit order", "scenarios")).toEqual([scenario]);
    expect(search("submitOrder", "scenarios")).toEqual([scenario]);
    expect(search("submitOrder", "nodes")).toEqual([method]);

    const whole = node("whole", "Confirm submitOrder", "Scenario", 13);
    const updated = new MapBrowser(graph([scenario, method, other, whole]));
    expect(updated.search({ type: "search", query: "submitOrder", filter: "scenarios", page: 0 }).rows).toEqual([whole]);
  });

  it("keeps navigation available when a pathological number of terms exceeds the index budget", () => {
    const nodes = Array.from({ length: 1001 }, (_, i) => node(String(i), "x ".repeat(1000)));
    nodes.push(node("target", "A unique match"));
    const browser = new MapBrowser(graph(nodes));
    const results = browser.search({ type: "search", query: "a unique match", filter: "nodes", page: 0 });
    expect(results.summary).toContain("Index limit");
    expect(results.rows.map(({ id }) => id)).toEqual(["target"]);
  });
});

describe("graph-assisted evidence", () => {
  it("follows each direction separately and records bounded, verifiable links with source references", () => {
    const engine = new FrameworkRetrieval(checkout);
    const fromScenario = engine.retrieve("Web checkout");
    expect(fromScenario.results.map(({ node }) => node.id)).toEqual(["web", "a", "def", "submit", "api"]);
    expect(fromScenario.results.at(-1)).toMatchObject({ path: ["web", "a", "def", "submit", "api"], match: "dependency", distance: 4,
      node: { file: "cart.ts", line: 5 } });
    expect(fromScenario.edges).toEqual(checkout.edges.filter(({ from }) => !["app", "b"].includes(from)));
    const reverse = engine.retrieve("POST /payments");
    expect(reverse.results.at(-1)).toMatchObject({ path: ["api", "submit", "def", "b", "app"], match: "caller", distance: 4, node: { id: "app" } });
    expect(reverse.results[1]?.score).toBe(reverse.results[0]!.score / 2);
    expect(engine.retrieve("POST /payments", 1).results).toHaveLength(2);
    expect(engine.retrieve("POST /payments", 0).results).toHaveLength(1);
    expect(() => engine.retrieve("POST", -1)).toThrow(RangeError);
    expect(() => engine.retrieve("POST", 7)).toThrow(RangeError);
    expect(engine.retrieve("POST /payments")).toEqual(reverse);
    expect(engine.retrieve("  ").results).toEqual([]);
    expect(engine.retrieve("When I pay").edges).toContainEqual({ from: "a", to: "def" });
  });

  it("reaches an unambiguous caller six links from an exact API request", () => {
    const handler = node("handler", "pay", "Handler", 8, "pay.ts");
    const fixture = node("fixture", "seeded checkout", "Fixture", 4, "fixtures.ts");
    const other = node("other", "Another matching definition", "Step definition", 9, "steps.ts");
    const full: MapGraph = {
      ...checkout,
      schemaVersion: 2,
      nodes: [...checkout.nodes, handler, fixture, other],
      edges: [...checkout.edges.filter(({ from }) => from !== "def"),
        { from: "def", to: "handler" }, { from: "handler", to: "fixture" }, { from: "fixture", to: "submit" },
        { from: "b", to: "other" }],
    };
    const engine = new FrameworkRetrieval(JSON.parse(serializeGraph(full)) as MapGraph);
    const evidence = engine.retrieve("POST /payments");
    expect(evidence).toMatchObject({ ambiguous: true, truncated: false, depth: 6, totalMatches: 1 });
    expect(evidence.results.map(({ node }) => node.id)).toEqual(["api", "submit", "fixture", "handler", "def", "a", "web"]);
    expect(evidence.results.at(-1)).toMatchObject({ node: { title: "Web checkout" }, match: "caller", distance: 6,
      score: evidence.results[0]!.score / 64, path: ["api", "submit", "fixture", "handler", "def", "a", "web"] });
    expect(engine.retrieve("POST /payments", 5).results.map(({ node }) => node.id))
      .toEqual(["api", "submit", "fixture", "handler", "def", "a"]);
  });

  it("keeps the complete path when two direct hits reach the same definition from opposite directions", () => {
    const engine = new FrameworkRetrieval(graph([
      node("scenario", "GET /pay"), node("step", "Given pay", "Step"),
      node("definition", "Payment", "Step definition"), node("pay", "GET /pay", "API request"),
      node("audit", "GET /audit", "API request"),
    ], [["scenario", "step"], ["step", "definition"], ["definition", "pay"], ["definition", "audit"]]));
    const { results } = engine.retrieve("GET /pay");
    expect(results.find((hit) => hit.node.id === "definition")).toMatchObject({
      path: ["pay", "definition"], match: "caller", distance: 1,
    });
    expect(results.find((hit) => hit.node.id === "audit")).toMatchObject({
      path: ["scenario", "step", "definition", "audit"], match: "dependency", distance: 3,
    });
  });

  it("does not infer dependencies through an ambiguous match in either direction", () => {
    const engine = new FrameworkRetrieval(graph([
      node("x", "Checkout"), node("y", "Given payment", "Step"), node("z", "Then nothing", "Step"),
      node("a", "First definition", "Step definition"), node("b", "Second definition", "Step definition"),
    ], [["x", "y"], ["x", "z"], ["y", "a"], ["y", "b"]]));
    const evidence = engine.retrieve("Checkout");
    expect(evidence.ambiguous).toBe(true);
    expect(evidence.results.map(({ node }) => node.id)).toEqual(["x", "y", "z"]);
    expect(evidence.unresolved).toEqual([{ id: "y", matchingDefinitions: 2 }, { id: "z", matchingDefinitions: 0 }]);
    expect(engine.retrieve("First definition").results).toHaveLength(1);
  });

  it("limits high fan-out, preserves the selected scope and invalidates old evidence on selection", () => {
    const nodes = Array.from({ length: 200 }, (_, i) => node(String(i), "Checkout", "Scenario", i + 1));
    const browser = new MapBrowser(graph(nodes));
    const result = browser.search({ type: "search", query: "Checkout", filter: "evidence", page: 0 });
    expect(result.total).toBe(8);
    expect(browser.evidence).toMatchObject({ totalMatches: 200, truncated: true });
    browser.select("0");
    expect(browser.evidence).toBeUndefined();
    expect(browser.search({ type: "search", query: "Checkout", filter: "scenarios", page: 7 }).rows.at(-1)?.line).toBe(200);
  });
});

it("preserves source order for an unmatched selection and bounds evidence from a busy scenario", () => {
  const feature = "features/checkout/department/checkout-validation.feature";
  const checkout = node("checkout", "Pay with an extended list of status checks", "Scenario", 2, feature);
  const steps = Array.from({ length: 8 }, (_, index) => node(`step-${index}`, `Then check receipt ${index}`, "Step", index + 3, feature));
  const orphan = node("orphan", "Abandoned code", "Method", 3, "draft.ts");
  const browser = new MapBrowser(graph([checkout, ...steps, orphan], steps.map(step => [checkout.id, step.id])));
  browser.select("missing");
  expect(browser.selected).toBe(checkout);
  browser.mode(true);
  expect(browser.slice()?.view.scope).toBe("scenario-flow");
  const evidence = browser.search({ type: "search", filter: "evidence", query: "status checks other", page: 0 });
  expect(evidence.rows[0]).toMatchObject({ id: checkout.id, reason: "Partial match" });
  expect(evidence.summary).toContain("Showing a selection");
  expect(evidence.rows).toHaveLength(6);
  const location = browser.search({ type: "search", filter: "evidence", query: "checkout-validation.feature:3", page: 0 });
  expect(location.rows[0]).toMatchObject({ id: "step-0", reason: "Source location · Missing definition" });
  expect(browser.search({ type: "search", filter: "evidence", query: "no matching reference", page: 0 }).rows).toEqual([]);
  browser.select(orphan.id);
  browser.mode(true);
  expect(browser.slice()).toBeUndefined();
  expect(browser.search({ type: "search", filter: "steps", query: "", page: 0 }).rows).toEqual([]);
  expect(browser.search({ type: "search", filter: "related", query: "", page: 0 }).rows).toEqual([]);
});

it("retains one compatibility-expanded literal for a shared title even after index fallback", () => {
  const title = "\ufdfa".repeat(4090) + " tail";
  const nodes = Array.from({ length: 256 }, (_, index) => node(String(index), title));
  const index = new TitleSearch(nodes, textIndexLimits.work);
  expect(index.limited).toBe(true);
  const retained = (index as unknown as { titles: ReadonlyMap<string, string> }).titles;
  expect(retained.size).toBe(1);
  expect(index.rank("tail", nodes).map(({ node }) => node.id)).toEqual(nodes.map(({ id }) => id));
});

it("bounds normalized single-token titles and still finds uncached compatibility matches", () => {
  const prefix = "\u2167".repeat(4090);
  const nodes = Array.from({ length: 600 }, (_, index) => node(String(index), `${prefix}${index}`));
  const last = node("last", `${prefix} ﬃlast`);
  nodes.push(last);
  const index = new TitleSearch(nodes, textIndexLimits.work);
  expect(index.limit).toContain("20,000,000 normalized title characters");
  const retained = (index as unknown as { titles: ReadonlyMap<string, string> }).titles;
  expect(retained.has(last.title)).toBe(false);
  expect(index.rank("ffilast", nodes).map(({ node }) => node.id)).toEqual(["last"]);
  const response = new MapBrowser(graph(nodes)).search({ type: "search", filter: "scenarios", query: "ffilast", page: 0 });
  expect(response.rows).toEqual([last]);
  expect(response.summary).toContain("Index limit reached. Using literal search.");
});

it("falls back to literal evidence search when vocabulary indexing would exceed the budget", () => {
  const nodes = Array.from({ length: 101 }, (_, row) =>
    node(String(row), Array.from({ length: 1000 }, (_, word) => `term${row * 1000 + word}`).join(" ")));
  nodes.push(node("receipt", "Invoice receipt"));
  const titles = new TitleSearch(nodes);
  expect(titles.limited).toBe(true);
  expect([...titles.vocabulary()]).toEqual([]);
  const browser = new MapBrowser(graph(nodes));
  const evidence = browser.search({ type: "search", filter: "evidence", query: "invoice", page: 0 });
  expect(evidence.rows).toEqual([expect.objectContaining({ id: "receipt", reason: "Partial match" })]);
  expect(evidence.summary).toContain("Index limit reached. Using literal search.");
});

it("can find a file location without matching case, and intersects all title terms for the picker", () => {
  const nodes = [
    node("pending", "Pending checkout", "Scenario", 2, "features/checkout.feature"),
    node("refund", "Pending refund"),
    node("complete", "Complete checkout"),
    node("punctuation", "???"),
  ];
  const search = new TitleSearch(nodes);
  const find = (query: string) => search.rank(query, nodes).map(({ node, match }) => [node.id, match]);
  expect(find("pending checkout")).toEqual([["pending", "exact"]]);
  expect(find("checkout pending")).toEqual([["pending", "terms"]]);
  expect(find("CHECKOUT.FEATURE:2")).toEqual([["pending", "location"]]);
  expect(find("???")).toEqual([["punctuation", "exact"]]);
  expect(find("nonexistent checkout")).toEqual([]);
  expect(new TitleSearch([]).rank("checkout", [])).toEqual([]);
});

it("searches titles when no source line matches a location", () => {
  const nodes = [node("literal", "Check cart.ts:20"), node("port", "Call api.shop.test:8443 twice"), node("line", "Pay", "Scenario", 7, "features/cart.feature")];
  const browser = new MapBrowser(graph(nodes));
  const search = (query: string, filter: "scenarios" | "evidence" = "scenarios") =>
    browser.search({ type: "search", query, filter, page: 0 }).rows.map(({ id }) => id);
  expect(search("cart.ts:20")).toEqual(["literal"]);
  expect(search("api.shop.test:8443")).toEqual(["port"]);
  expect(search("api.shop.test:8443", "evidence")).toEqual(["port"]);
  expect(search("cart.feature:7")).toEqual(["line"]);
  expect(search("cart.feature:8")).toEqual([]);
});

it("keeps source order in the picker when equal scores differ only by rounding", () => {
  // At mean length 45, the adjusted length penalty per occurrence is equal for the first two.
  const nodes = [43, 72, ...Array<number>(8).fill(42), 44].map((length, i) => {
    const count = i === 0 ? 2 : i === 1 ? 3 : 1;
    return node(String(i), "invoice ".repeat(count) + "x ".repeat(length - count));
  });
  const first = (rows: MapNode[]) => new MapBrowser(graph(rows))
    .search({ type: "search", query: "invoice", filter: "scenarios", page: 0 }).rows.slice(0, 2).map(({ id }) => id);
  expect(first(nodes)).toEqual(["0", "1"]);
  expect(first([...nodes].reverse())).toEqual(["1", "0"]);
});

it("ranks a digit-bearing name by the words inside it in the picker", () => {
  const nodes = [node("long", "Reopen the checkout after a long wait"), node("version", "CheckoutV2 opens")];
  const rows = new MapBrowser(graph(nodes)).search({ type: "search", query: "checkout", filter: "scenarios", page: 0 }).rows;
  expect(rows.map(({ id }) => id)).toEqual(["version", "long"]);
});

it.each([
  "Authorization: manager approves refunds over 100", "Authorization: admin can approve refunds", "Authorization: PayPal approves refunds over $1,000.50.",
  "Authorization: users (admins) may approve", "Authorization = two-step approval isn't optional", "Authorization: the key is swordfish",
  "Authorization: correct horse battery staple", "Authorization header is required for refunds",
  "Basic checkout must succeed", "Basic Checkout opens", "BASIC PayPal refund", "Basic sign-in works", "Basic authentication", "the Basic plan",
  "Choose the Basic plan for 3 projects", "Basic swordfish",
  ...["Only", "Ok", "Old", "Olga", "Ogle"].flatMap((word) => [`Authorization: ${word} admins may refund`, `Basic ${word}`]),
  "Basic API access", "Basic SSO login", "Basic JBSW opens", 'Choose "Basic API access"', "Authorization: only API admins may refund",
])("keeps the ordinary wording %s in labels", (text) => {
  expect(redactFrameworkMapText(text)).toBe(text);
});

const encoded = (text: string) => Buffer.from(text).toString("base64");

it.each([
  "Authorization: Bearer hunter", "Authorization: Basic hunter", "Authorization: Token hunter two three four", "Authorization: hunter",
  "Authorization: Custom hunter", "Authorization: Negotiate hunter two three", "Authorization: ApiKey hunter two three", "Authorization:\n hunter",
  "Authorization: Custom abc\r\n hunter", "Authorization: manager approves refunds\n aHVudGVyOmh1bnRlcg==", "Authorization: my key is a8Hunter9",
  "Authorization: use key hunter=1", "Authorization: 'hunter two three four'", '"authorization": "hunter two three four"', 'authorization "hunter"',
  "Proxy-Authorization: Digest username=hunter", "basic hunter2", "Basic HUNTER", "Bearer hunter", "basic\n hunter",
  "Authorization: one two three password: hunter", "password=hunter", "Authorization: one two three\n four hunter",
  "Authorization:\n one two three hunter", 'Authorization: the key is "hunter"', "Authorization: use the key HUNTER",
])("removes the credential from %s", (text) => {
  expect(redactFrameworkMapText(text)).toContain("[redacted]");
  expect(redactFrameworkMapText(text)).not.toMatch(/hunter|aHVud/i);
});

it.each([
  "Authorization: 4929 1234 5678 9012", "Authorization: JBSW EHPK ABCD WXYZ", "Authorization: the card is 492 912 345", "Basic 4821",
  "Authorization: the pin is 4821", "Basic JBSW", "Basic ABCDEF access", "Basic JBSW I",
  "Authorization: JBSW EHPK ABCD wxyz", "Authorization: JBSW EHPK wxyz", "Basic JBSW EHPK opens", "Basic JBSW EHPK ABCD opens",
])("removes digit-only and capital-only groups from %s", (text) => {
  expect(redactFrameworkMapText(text)).toMatch(/^(?:Authorization: )?\[redacted\](?: access| opens)?$/);
});

it.each([
  ["Jim:gable", encoded("Jim:gable")], ["without padding", encoded("alice:wonder").replaceAll("=", "")],
  ["with the URL-safe alphabet", Buffer.from("zoë:ÿÿ>>??").toString("base64url")], ["ending a sentence", `${encoded("Jim:gable")}.`],
  ["in Latin-1", Buffer.from("Jim:fäble", "latin1").toString("base64")], ["with a line break and no padding", encoded("Jim:gab\n").replaceAll("=", "")],
  ["with an empty user", encoded(`:${"a7Kd".repeat(13)}`)],
  ["with an empty user and a word-shaped value", encoded(":gallery").replaceAll("=", "")],
])("removes an encoded user and password %s after Basic", (_, value) => {
  expect(redactFrameworkMapText(`I send the header value "Basic ${value}"`)).not.toContain(value.replace(/\.$/, ""));
});
