import { describe, expect, it } from "vitest";
import { mapAction } from "../../webview/framework-map-protocol";
import { isProjectSearchAction } from "../../webview/project-search-protocol";
import {
  hasValidHostBody,
  isHostEnvelopeHeader,
  parseClientEnvelope,
  WEBVIEW_LINK_ROW_LIMIT,
  WEBVIEW_PROJECT_LIMIT,
  WEBVIEW_PROTOCOL_VERSION,
  type BoardHostMessage,
  type SurfaceName,
} from "../../webview/protocol";
import { isStoryAction } from "../../webview/story-protocol";

function client(surface: SurfaceName | "shell", body: object, overrides: Record<string, unknown> = {}): object {
  return { version: WEBVIEW_PROTOCOL_VERSION, session: "session", revision: surface === "shell" ? 0 : 4, surface, body, ...overrides };
}

function host(surface: SurfaceName | "shell", body: object): object {
  return { version: WEBVIEW_PROTOCOL_VERSION, session: "session", revision: 2, surface, body };
}

// The two checks the client router runs on every host message, in its order.
function accepted(value: unknown, session: string, revision: number): boolean {
  return isHostEnvelopeHeader(value, session, revision) && hasValidHostBody(value);
}

function acceptedHost(surface: SurfaceName | "shell", body: object): boolean {
  return accepted(host(surface, body), "session", 1);
}

function boardRender(matrixRows = 1): Extract<BoardHostMessage, { type: "render" }> {
  const section = { total: 0, filtered: 0, page: 0, pageSize: 25, pageCount: 0, query: "", filtering: false, selection: "none" } as const;
  const verb = { label: "Action", enabled: false, hint: "Pick an item" };
  return {
    type: "render", scenarios: [], available: [], mapped: [], sections: { untraced: section, available: section, mapped: section }, pageSize: 25,
    matrix: [{ file: "features/large.feature", count: matrixRows, rows: Array.from({ length: matrixRows }, (_, index) => ({
      requirement: `REQ-${index}`, test: `TEST-${index}`, scenario: `Scenario ${index}`, tag: `@TEST_${index}`,
      result: "passed", file: "features/large.feature", projects: ["CALC"],
    })) }], matrixPage: { filtered: matrixRows, page: 0, pageSize: 25, pageCount: Math.ceil(matrixRows / 25) },
    executions: [], availableEmptyText: "No tests", filtering: false, projects: ["CALC"], project: "", scoped: false,
    createVerb: verb, syncVerb: verb, syncScopeVerb: verb, untracedHelper: "", testSetVerb: verb, addToTestSetVerb: verb, testPlanVerb: verb,
    addToTestPlanVerb: verb, mappingHelper: "", executionVerb: verb,
  };
}

describe("webview protocol", () => {
  it("routes shell navigation and link selection through their own message contracts", () => {
    expect(parseClientEnvelope(client("shell", { type: "ready" }))).toBeDefined();
    expect(parseClientEnvelope(client("shell", { type: "tab", tab: "publish" }))).toBeDefined();
    expect(parseClientEnvelope(client("shell", { type: "tab", tab: "settings" }))).toBeUndefined();
    expect(parseClientEnvelope(client("link", { type: "cancel" }))).toBeDefined();
    expect(parseClientEnvelope(client("link", { type: "search", value: "CALC" }))).toBeDefined();
    expect(parseClientEnvelope(client("link", { type: "openLinked", key: "CALC-7" }))).toBeDefined();
    expect(parseClientEnvelope(client("link", { type: "unlink", key: "CALC-7" }))).toBeDefined();
    expect(parseClientEnvelope(client("link", { type: "unlink", key: 7 }))).toBeUndefined();

    expect(acceptedHost("shell", { type: "activate", tab: "mapping" })).toBe(true);
    expect(acceptedHost("shell", { type: "linkTab", visible: true, title: "Link CALC-7" })).toBe(true);
    expect(acceptedHost("shell", { type: "linkTab", visible: "yes" })).toBe(false);
    expect(acceptedHost("shell", { type: "activate", tab: "settings" })).toBe(false);
  });

  it("accepts populated link picker results and rejects malformed remote rows", () => {
    expect(acceptedHost("link", { type: "reset", title: "Link test", searchPlaceholder: "Search tests" })).toBe(true);
    expect(acceptedHost("link", { type: "busy", busy: false })).toBe(true);
    expect(acceptedHost("link", { type: "rows", rows: [
      { id: "CALC-7", key: "CALC-7", kind: "test", summary: "Adds tax" },
      { id: "create", key: "", kind: "create", summary: "Create new test" },
    ] })).toBe(true);
    expect(acceptedHost("link", { type: "linked", rows: [
      { key: "CALC-7", summary: "Adds tax", remoteMissing: false },
      { key: "CALC-8", remoteMissing: true },
    ] })).toBe(true);
    expect(acceptedHost("link", { type: "rows", rows: [{ id: "CALC-7", key: "CALC-7", kind: "issue" }] })).toBe(false);
    expect(acceptedHost("link", { type: "linked", rows: [{ key: "CALC-8", remoteMissing: "yes" }] })).toBe(false);
    expect(acceptedHost("link", { type: "rows", rows: [{ id: "CALC-7", key: "CALC-7", kind: "test", token: "secret" }] })).toBe(false);
    const rows = Array.from({ length: WEBVIEW_LINK_ROW_LIMIT + 1 }, (_, index) => ({ id: `CALC-${index}`, key: `CALC-${index}`, kind: "test" }));
    expect(acceptedHost("link", { type: "rows", rows: rows.slice(1) })).toBe(true);
    expect(acceptedHost("link", { type: "rows", rows })).toBe(false);
  });

  it("accepts publish creation and search requests with bounded user input", () => {
    const create = { mode: "create-new", project: "CALC", summary: "Nightly run", testPlanKey: "CALC-2", environments: ["chrome", "firefox"] };
    expect(parseClientEnvelope(client("publish", { type: "confirm", runId: "run-1", request: create, attachments: ["/tmp/trace.zip"] }))).toBeDefined();
    expect(parseClientEnvelope(client("publish", { type: "confirm", runId: "run-1", request: { ...create, environments: [4] }, attachments: [] }))).toBeUndefined();
    expect(parseClientEnvelope(client("publish", { type: "confirm", runId: "run-1", request: { ...create, project: "x".repeat(513) }, attachments: [] }))).toBeUndefined();
    expect(parseClientEnvelope(client("publish", { type: "confirm", runId: "run-1", request: { ...create, unknown: true }, attachments: [] }))).toBeUndefined();
    expect(parseClientEnvelope(client("publish", { type: "confirm", runId: "run-1", request: null, attachments: [] }))).toBeUndefined();
    expect(parseClientEnvelope(client("publish", { type: "search", token: 8, kind: "test-plan", query: "CALC" }))).toBeDefined();
    expect(parseClientEnvelope(client("publish", { type: "search", token: -1, kind: "test-plan", query: "CALC" }))).toBeUndefined();
    expect(parseClientEnvelope(client("publish", { type: "attachPending", runId: "run-1" }))).toBeDefined();
    expect(parseClientEnvelope(client("publish", { type: "browse" }))).toBeDefined();
  });

  it("admits the populated publish model and validates search and attachment results", () => {
    const run = {
      id: "run-1", label: "Checkout", subtitle: "4 scenarios", defaultSummary: "Checkout nightly run",
      project: { value: "CALC", fromDerivation: true, fromScope: false }, prefillPlanKey: "CALC-2",
      republish: { target: "CALC-9", publishedAt: 1_700_000_000, mode: "append", outcomeUnknown: false, operationId: "op-1" },
      pendingAttachments: { target: "CALC-9", count: 2 },
    };
    const attachment = { path: "/tmp/trace.zip", name: "trace.zip", size: 42 };
    const model = {
      title: "Publish run", runs: [run], selectedRunId: "run-1", jiraSearchAvailable: true,
      knownProjectKeys: ["CALC"], attachments: { available: true, suggestions: [attachment], uploadLimitBytes: 1024, evidenceStream: "both" },
    };
    expect(acceptedHost("publish", { type: "model", model })).toBe(true);
    const keys = Array.from({ length: WEBVIEW_PROJECT_LIMIT + 1 }, (_, index) => `CALC${index}`);
    expect(acceptedHost("publish", { type: "model", model: { ...model, knownProjectKeys: keys.slice(1) } })).toBe(true);
    expect(acceptedHost("publish", { type: "model", model: { ...model, knownProjectKeys: keys } })).toBe(false);
    expect(acceptedHost("board", { ...boardRender(), projects: keys.slice(1), projectOverflow: 1 })).toBe(true);
    expect(acceptedHost("board", { ...boardRender(), projects: keys })).toBe(false);
    expect(acceptedHost("board", { ...boardRender(), projectOverflow: 1.5 })).toBe(false);
    expect(acceptedHost("publish", { type: "runs", runs: [run], selectedRunId: "run-1" })).toBe(true);
    expect(acceptedHost("publish", { type: "retry", runs: [run], selectedRunId: "run-1" })).toBe(true);
    for (const override of [{ project: "CALC" }, { republish: { target: "CALC-9", publishedAt: "yesterday" } }, { pendingAttachments: 2 }]) {
      expect(acceptedHost("publish", { type: "model", model: { ...model, runs: [{ ...run, ...override }] } })).toBe(false);
    }
    expect(acceptedHost("publish", { type: "search-result", token: 8, kind: "execution", items: [{ key: "CALC-9", label: "Nightly run" }] })).toBe(true);
    expect(acceptedHost("publish", { type: "browse-result", items: [attachment] })).toBe(true);
    expect(acceptedHost("publish", { type: "attachment-error", text: "File unavailable" })).toBe(true);
    expect(acceptedHost("publish", { type: "pending-busy", runId: "run-1", busy: true })).toBe(true);
    expect(acceptedHost("publish", { type: "pending-result", runId: "run-1", remaining: 1 })).toBe(true);
    expect(acceptedHost("publish", { type: "settled" })).toBe(true);

    expect(acceptedHost("publish", { type: "model", model: { ...model, runs: [{ ...run, republish: "CALC-9" }] } })).toBe(false);
    expect(acceptedHost("publish", { type: "model", model: { ...model, runs: [{ ...run, project: { value: "CALC", fromDerivation: "yes" } }] } })).toBe(false);
    expect(acceptedHost("publish", { type: "model", model: { ...model, runs: [{ ...run, pendingAttachments: { target: "CALC-9", count: -1 } }] } })).toBe(false);
    expect(acceptedHost("publish", { type: "model", model: { ...model, attachments: { ...model.attachments, evidenceStream: "unfiltered" } } })).toBe(false);
    expect(acceptedHost("publish", { type: "search-result", token: 8, kind: "execution", items: [{ key: "CALC-9", label: 4 }] })).toBe(false);
    expect(acceptedHost("publish", { type: "browse-result", items: [{ ...attachment, size: -1 }] })).toBe(false);
    expect(acceptedHost("publish", { type: "pending-result", runId: "run-1", remaining: -1 })).toBe(false);
    expect(acceptedHost("publish", { type: "search-result", token: 8, kind: "execution", items: [], secret: "echo" })).toBe(false);
  });
  it("accepts only exact, bounded privileged client messages", () => {
    expect(parseClientEnvelope(client("board", { type: "addToTestPlan" }))).toBeDefined();
    expect(parseClientEnvelope(client("board", { type: "runSelected" }))).toBeUndefined();
    expect(parseClientEnvelope(client("link", { type: "confirm", id: "CALC-1" }))).toBeDefined();
    expect(parseClientEnvelope(client("link", { type: "confirm", id: "x".repeat(513) }))).toBeUndefined();
    expect(parseClientEnvelope(client("link", { type: "confirm", id: "CALC-1", extra: true }))).toBeUndefined();
    expect(parseClientEnvelope(client("publish", { type: "confirm", runId: "run", request: { mode: "append", executionKey: "CALC-1" }, attachments: Array(65).fill("a") }))).toBeDefined();
    expect(parseClientEnvelope(client("publish", { type: "confirm", runId: "run", request: { mode: "append", executionKey: "CALC-1" }, attachments: Array(129).fill("a") }))).toBeUndefined();
  });

  it("keeps action-specific text limits, empty strings and optional fields", () => {
    expect(parseClientEnvelope(client("board", { type: "search", value: "x".repeat(512) }, { session: "s".repeat(128) }))).toBeDefined();
    expect(parseClientEnvelope(client("board", { type: "search", value: "x".repeat(513) }))).toBeUndefined();
    expect(parseClientEnvelope(client("board", { type: "search", value: "" }, { session: "" }))).toBeDefined();
    expect(parseClientEnvelope(client("board", { type: "search", value: "" }, { session: "s".repeat(129) }))).toBeUndefined();
    expect(parseClientEnvelope(client("board", { type: "open", key: "" }))).toBeUndefined();
    const pending = { type: "attachPending", runId: "run-1" };
    expect(parseClientEnvelope(client("publish", { ...pending, publicationId: "x".repeat(2048) }))).toBeDefined();
    expect(parseClientEnvelope(client("publish", { ...pending, publicationId: undefined }))).toBeDefined();
    expect(parseClientEnvelope(client("publish", { ...pending, publicationId: "x".repeat(2049) }))).toBeUndefined();
    expect(parseClientEnvelope(client("publish", { ...pending, publicationId: null }))).toBeUndefined();
    expect(parseClientEnvelope(client("publish", { ...pending, secret: "unexpected" }))).toBeUndefined();
    expect(parseClientEnvelope(client("publish", Object.assign(Object.create({ runId: "run-1" }) as object, {
      type: "attachPending",
    })))).toBeUndefined();

    const project = { type: "search", instance: "project", revision: 1, query: "" };
    expect(isProjectSearchAction(project, "project", 1)).toBe(true);
    expect(isProjectSearchAction({ ...project, query: "x".repeat(2048) }, "project", 1)).toBe(true);
    expect(isProjectSearchAction({ ...project, query: "x".repeat(2049) }, "project", 1)).toBe(false);
    for (const [field, limit] of [["key", 100], ["query", 200], ["localId", 51]] as const) {
      const link = { type: "linkField", revision: 1, field, value: "" };
      expect(isStoryAction(link, 1)).toBe(true);
      expect(isStoryAction({ ...link, value: "x".repeat(limit) }, 1)).toBe(true);
      expect(isStoryAction({ ...link, value: "x".repeat(limit + 1) }, 1)).toBe(false);
    }
    const map = { type: "search", query: "", page: 0, filter: "nodes" };
    expect(mapAction(map)).toBe(true);
    expect(mapAction({ ...map, query: "x".repeat(256) })).toBe(true);
    expect(mapAction({ ...map, query: "x".repeat(257) })).toBe(false);
    expect(mapAction({ type: "select", id: "x".repeat(4096) })).toBe(true);
    expect(mapAction({ type: "select", id: "x".repeat(4097) })).toBe(false);
  });

  it("accepts only a story action mode and its scenario row handle", () => {
    const body = { type: "linkStory", scenario: "/ws/checkout.feature\n3\nPay by card", mode: "story" };
    expect(parseClientEnvelope(client("board", body))).toBeDefined();
    expect(parseClientEnvelope(client("board", { ...body, mode: "criterion", key: "SHOP-1" }))).toBeDefined();
    for (const invalid of [
      { mode: "test" }, { scenario: "" }, { scenario: 3 }, { key: "" }, { key: null }, { filePath: "/ws/other.feature" },
    ]) {
      expect(parseClientEnvelope(client("board", { ...body, ...invalid }))).toBeUndefined();
    }
    expect(parseClientEnvelope(client("link", body))).toBeUndefined();
  });

  it("bounds every scenario handle by the path limit and refuses an empty one", () => {
    const longest = "x".repeat(2_048);
    const messages = (scenario: string): object[] => [
      { type: "drop", scenario, key: "CALC-1" }, { type: "unlink", scenario, key: "CALC-1" }, { type: "pushText", scenario, key: "CALC-1" },
      { type: "linkStory", scenario, mode: "story" }, { type: "select", target: "scenario", id: scenario, on: true },
    ];
    const admitted = (scenario: string): boolean[] => messages(scenario).map((body) => parseClientEnvelope(client("board", body)) !== undefined);
    expect(admitted(longest)).toEqual(Array(5).fill(true));
    expect(admitted(`${longest}x`)).toEqual(Array(5).fill(false));
    expect(admitted("")).toEqual(Array(5).fill(false));
  });

  it("accepts a stale notice with or without the Sync state and nothing else", () => {
    const syncVerb = { label: "Syncing", enabled: false, hint: "" };
    expect(acceptedHost("board", { type: "stale" })).toBe(true);
    expect(acceptedHost("board", { type: "stale", syncVerb })).toBe(true);
    expect(acceptedHost("board", { type: "stale", syncVerb: "Syncing" })).toBe(false);
    expect(acceptedHost("board", { type: "stale", syncVerb, extra: true })).toBe(false);
  });

  // The Executions rows and the test card keys share this message, and the key is the whole request.
  it("accepts an open request only for a non-empty issue key", () => {
    expect(parseClientEnvelope(client("board", { type: "open", key: "CALC-1" }))).toBeDefined();
    expect(parseClientEnvelope(client("board", { type: "open", key: "" }))).toBeUndefined();
    expect(parseClientEnvelope(client("board", { type: "open" }))).toBeUndefined();
    expect(parseClientEnvelope(client("board", { type: "open", key: "CALC-1", extra: true }))).toBeUndefined();
    expect(parseClientEnvelope(client("board", { type: "open", key: "x".repeat(513) }))).toBeUndefined();
  });

  // The select-all posts an intent, never a key list, so the whole message is one list name and one flag.
  it("accepts a select-all intent for a known test list only", () => {
    expect(parseClientEnvelope(client("board", { type: "select-scope", section: "available", on: true }))).toBeDefined();
    expect(parseClientEnvelope(client("board", { type: "select-scope", section: "mapped", on: false }))).toBeDefined();
    expect(parseClientEnvelope(client("board", { type: "select-scope", section: "untraced", on: true }))).toBeUndefined();
    expect(parseClientEnvelope(client("board", { type: "select-scope", section: "everything", on: true }))).toBeUndefined();
    expect(parseClientEnvelope(client("board", { type: "select-scope", section: "available" }))).toBeUndefined();
    expect(parseClientEnvelope(client("board", { type: "select-scope", section: "available", on: "yes" }))).toBeUndefined();
    expect(parseClientEnvelope(client("board", { type: "select-scope", target: "test", section: "available", on: true }))).toBeUndefined();
    expect(parseClientEnvelope(client("board", { type: "select-scope", section: "available", on: true, keys: ["CALC-1"] }))).toBeUndefined();
  });

  it("rejects a section meta with an unknown select-all state", () => {
    const base = boardRender();
    const body = { ...base, sections: { ...base.sections, available: { ...base.sections.available, selection: "most" } } };
    expect(accepted({ version: 1, session: "session", revision: 2, surface: "board", body }, "session", 1)).toBe(false);
  });

  it("accepts Matrix page requests and rejects malformed Matrix page metadata", () => {
    expect(parseClientEnvelope(client("board", { type: "page", section: "matrix", step: "next" }))).toBeDefined();
    const base = boardRender();
    const envelope = { version: 1, session: "session", revision: 2, surface: "board" };
    expect(accepted({ ...envelope, body: { ...base, matrixPage: { ...base.matrixPage, pageSize: 0 } } }, "session", 1)).toBe(false);
    expect(accepted({ ...envelope, body: { ...base, matrixPage: { ...base.matrixPage, extra: true } } }, "session", 1)).toBe(false);
  });

  it("rejects malformed, wrong-version, wrong-session and unknown-surface envelopes", () => {
    expect(parseClientEnvelope(client("board", { type: "drop", scenario: "s", key: "CALC-1" }, { version: 2 }))).toBeUndefined();
    expect(parseClientEnvelope(client("board", { type: "drop", scenario: "s", key: "CALC-1" }, { surface: "unknown" }))).toBeUndefined();
    expect(accepted({ version: 1, session: "other", revision: 2, surface: "board", body: boardRender() }, "session", 1)).toBe(false);
  });

  it("rejects stale and malformed host messages without rejecting a valid current render", () => {
    const valid = { version: 1, session: "session", revision: 2, surface: "board", body: boardRender() };
    expect(accepted(valid, "session", 1)).toBe(true);
    expect(accepted(valid, "session", 2)).toBe(false);
    expect(accepted({ ...valid, revision: 3, body: { type: "render" } }, "session", 2)).toBe(false);
    expect(accepted({ ...valid, surface: "publish", body: { type: "publish-busy", busy: true } }, "session", 1)).toBe(true);
    expect(accepted({ ...valid, surface: "publish", body: { type: "publish-busy", busy: true, extra: true } }, "session", 1)).toBe(false);
    expect(acceptedHost("board", { type: "syncProgress", text: "Refreshing CALC" })).toBe(true);
    expect(acceptedHost("board", { type: "syncProgress", text: 5 })).toBe(false);
  });

  it("preserves unpaginated large-board projections", () => {
    const matrix = { version: 1, session: "session", revision: 2, surface: "board", body: boardRender(300) };
    expect(accepted(matrix, "session", 1)).toBe(true);

    const base = boardRender(0);
    const links = Array.from({ length: 300 }, (_, index) => ({
      name: `Scenario ${index}`, location: `features/large.feature:${index + 1}`, unlinkId: `scenario-${index}`,
    }));
    const mapped = {
      version: 1, session: "session", revision: 2, surface: "board",
      body: { ...base, mapped: [{ key: "CALC-1", pills: [], links, reqKeys: Array.from({ length: 300 }, (_, index) => `CALC-${index}`), selected: false }] },
    };
    expect(accepted(mapped, "session", 1)).toBe(true);

    const activities = Array.from({ length: 300 }, (_, index) => ({
      action: `Publish ${index}`, resultsImported: "1", passRate: "100%", publishedAt: "now",
    }));
    const executions = {
      version: 1, session: "session", revision: 2, surface: "board",
      body: { ...base, executions: [{ kind: "group", key: "CALC-1", keyLabel: "CALC-1", summary: "Run", latestPublishedAt: "now", activityCount: 300, activities }] },
    };
    expect(accepted(executions, "session", 1)).toBe(true);

    const unknown = {
      kind: "unknown", key: "", keyLabel: "Unknown execution", summary: "Unmatched run",
      activityCount: 1, action: "Publish", resultsImported: "1", passRate: "100%", publishedAt: "now",
    };
    expect(acceptedHost("board", { ...base, executions: [unknown] })).toBe(true);
    expect(acceptedHost("board", { ...base, executions: [{ ...unknown, key: "CALC-9" }] })).toBe(false);
  });

  it("rejects a projection whose card-level string arrays and links exceed the aggregate budget", () => {
    const base = boardRender(0);
    const scenarios = Array.from({ length: 300 }, (_, index) => ({
      name: `Scenario ${index}`, location: "features/large.feature:1", dropId: `scenario-${index}`,
      pills: Array(64).fill("@smoke"), reqKeys: Array(64).fill("REQ-1"), selected: false,
    }));
    const link = { name: "Scenario", location: "features/large.feature:1", unlinkId: "scenario-1" };
    const mapped = Array.from({ length: 100 }, (_, index) => ({
      key: `CALC-${index}`, pills: Array(64).fill("smoke"), links: Array(64).fill(link), reqKeys: [], selected: false,
    }));
    const envelope = {
      version: 1, session: "session", revision: 2, surface: "board", body: { ...base, scenarios, mapped },
    };

    expect(accepted({ ...envelope, body: { ...envelope.body, mapped: mapped.slice(0, 1) } }, "session", 1)).toBe(true);
    expect(accepted(envelope, "session", 1)).toBe(false);
  });

  it("rejects matrix projects and execution activities that collectively exceed the aggregate budget", () => {
    const base = boardRender(0);
    const scenarios = Array.from({ length: 200 }, (_, index) => ({
      name: `Scenario ${index}`, location: "features/large.feature:1", dropId: `scenario-${index}`,
      pills: Array(64).fill("@smoke"), reqKeys: Array(64).fill("REQ-1"), selected: false,
    }));
    const row = {
      requirement: "REQ-1", test: "TEST-1", scenario: "Scenario", tag: "@TEST_1",
      result: "passed", file: "features/large.feature", projects: Array(64).fill("CALC"),
    };
    const matrix = Array.from({ length: 200 }, (_, index) => ({ file: `features/${index}.feature`, count: 1, rows: [row] }));
    const activity = { action: "Publish", resultsImported: "1", passRate: "100%", publishedAt: "now" };
    const executions = Array.from({ length: 200 }, (_, index) => ({
      kind: "group", key: `CALC-${index}`, keyLabel: `CALC-${index}`, summary: "Run",
      latestPublishedAt: "now", activityCount: 64, activities: Array(64).fill(activity),
    }));
    const envelope = {
      version: 1, session: "session", revision: 2, surface: "board", body: { ...base, scenarios, matrix, executions },
    };

    expect(accepted(envelope, "session", 1)).toBe(false);
  });
});
