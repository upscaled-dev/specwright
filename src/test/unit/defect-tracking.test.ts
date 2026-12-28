import { describe, expect, it, vi } from "vitest";
import { promises as fs } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as vscode from "vscode";
import type { Memento } from "vscode";
import { WorkspaceTrust } from "../../core/workspace-trust";
import { ExecutionFailure } from "../../core/execution-gateway";
import type { ExecutionGateway, RunCompletion, RunIntent } from "../../core/run-contracts";
import { DefectCases, executionCase, readDefectCases } from "../../defects/defect-cases";
import { DefectsTeamPanel } from "../../defects/defects-team-panel";
import { captureDefectFile } from "../../defects/defect-evidence";
import { originalFailure, verifyDefectCase } from "../../defects/defect-verification";
import { DefectTracking } from "../../defects/defect-tracking";
import { associatedCases, trackingScope } from "../../defects/defect-tracking-scope";
import type { CapturedFailure, DefectHistory, DefectRun } from "../../defects/defect-history";
import { locateDefectFailure, openDefectSource } from "../../defects/defect-navigation";
import { applyDefectTransition, registerTrackedDefect, reviewDefectTransitions, searchTrackedDefects, trackedDefectDetail } from "../../defects/jira-defect-tracking";
import { FeatureParser } from "../../parsers/feature-parser";
import { nodeEvidenceFs } from "../../traceability/evidence-resolution";
import { readFileVersion } from "../../traceability/file-version";
import { Logger } from "../../utils/logger";
import { normalizePathKey } from "../../utils/playwright-json-parser";
import { parseDefectsClientMessage, type DefectsHostMessage, type TrackedDefect } from "../../webview/defects-protocol";
import { jiraIssueIdentity } from "../../webview/jira-issue-id";
import { jiraBasicAuthHeader, type FetchLike } from "../../xray/jira-project-search";
import { makeConfig } from "./helpers/test-executor-driver";

describe("shared defect discovery", () => {
  it("lets two Jira accounts discover additive associations by suite, project and exact example", async () => {
    const scope = trackingScope("checkout", ["SHOP", "PAY"])!;
    const priya = { email: "priya@example.com", token: "priya-token" };
    const alex = { email: "alex@example.com", token: "alex-token" };
    const seen = new Set();
    const issue = {
      id: "30500", key: "SHOP-305", fields: {
        summary: "Visa checkout returns a gateway timeout", status: { id: "1", name: "Open" },
        reporter: { displayName: "Priya Shah" }, labels: ["payment"],
      },
    };
    const requests: string[] = [];
    const fetchImpl: FetchLike = async (url, init) => {
      seen.add(new Headers(init.headers).get("Authorization"));
      const route = new URL(url).pathname;
      if (route.endsWith("/search/jql")) {
        const { jql } = JSON.parse(String(init.body)) as { jql: string };
        requests.push(jql);
        expect(jql).toContain('project in ("SHOP", "PAY")');
        const labels = Array.from(jql.matchAll(/labels = "([^"]+)"/g), (match) => match[1]);
        const issues = labels.every((value) => issue.fields.labels.includes(value ?? "")) ? [issue] : [];
        return Response.json({ isLast: true, issues });
      }
      expect(route).toBe("/rest/api/3/issue/30500");
      if (init.method === "PUT") {
        const { update } = JSON.parse(String(init.body)) as { update: { labels: { add: string }[] } };
        for (const { add } of update.labels) {issue.fields.labels.push(add);}
        return new Response(null, { status: 204 });
      }
      return Response.json(issue);
    };
    const connect = (credentials: typeof priya) => ({
      site: "checkout.atlassian.net", credentials, logger: Logger.create(), fetchImpl, signal: new AbortController().signal,
    });

    const visa = { id: "pay-card", example: "visa" };
    await registerTrackedDefect(connect(priya), scope, issue.id, visa);
    const before = await searchTrackedDefects(connect(alex), scope, visa);
    expect(before.issues).toEqual([expect.objectContaining({
      id: issue.id, key: issue.key, title: issue.fields.summary, reporter: "Priya Shah", cases: expect.arrayContaining([visa]),
    })]);
    expect((await searchTrackedDefects(connect(alex), scope, { id: "pay-card", example: "amex" })).issues).toEqual([]);
    await registerTrackedDefect(connect(alex), scope, issue.id, { id: "refund" });
    expect((await searchTrackedDefects(connect(priya), scope, { id: "refund" })).issues[0]?.key).toBe(issue.key);
    expect(issue.fields.labels).toEqual(["payment", "sw-checkout", "sw1.checkout.pay-card", "sw1.checkout.pay-card.visa", "sw1.checkout.refund"]);
    await registerTrackedDefect(connect(alex), scope, issue.id);
    expect((await searchTrackedDefects(connect(priya), scope)).issues[0]?.key).toBe(issue.key);
    expect(seen).toEqual(new Set([jiraBasicAuthHeader(priya), jiraBasicAuthHeader(alex)]));
    expect(requests).toHaveLength(4);
  });
});

const scope = trackingScope("checkout", ["SHOP", "PAY"])!;
const logger = Logger.create();
const version = "2026-10-24T00:00:00Z";

function wireIssue(key = "SHOP-305") {
  return {
    id: "30500", key, fields: {
      summary: "Visa checkout returns a gateway timeout", status: { id: "1", name: "Open", statusCategory: { key: "todo" } },
      updated: version, labels: ["sw-checkout", "sw1.checkout.pay-card.visa"],
      reporter: { displayName: "Priya Shah" }, assignee: { displayName: "Sam Lee" }, resolution: { name: "" },
    },
  };
}

function jira(fetchImpl: FetchLike, email = "alex@example.com") {
  return { site: "checkout.atlassian.net", credentials: { email, token: "token" }, logger,
    fetchImpl, signal: new AbortController().signal };
}

function storage() {
  const entries = new Map<string, unknown>();
  return {
    get: (key: string, fallback?: unknown) => entries.get(key) ?? fallback,
    update: async (key: string, value: unknown) => {entries.set(key, structuredClone(value));},
  } as Pick<Memento, "get" | "update">;
}

describe("repository identity", () => {
  it("resolves stable IDs after a source move and omits ambiguous declarations", () => {
    const parser = FeatureParser.create(logger);
    const parse = (lines: string[]) => parser.parseFeatureContent(lines.join("\n"), { deferExampleSubstitution: true })!;
    const feature = parse([
      "@SW_CASE_inherited", "Feature: Checkout",
      "  Scenario: Old draft", "    Given a checked out repo",
      "  @SW_CASE_pay-card", "  Scenario Outline: Pay with <card>", "    When I pay with <card>",
      "    Examples:", "      | card | sw_example_id |", "      | Visa | visa |", "      | Amex | amex |",
      "    Examples:", "      | card | sw_example_id |", "      | Invalid | not valid |", "      | No ID | |",
    ]);
    const moved = new DefectCases();
    moved.add("/new-root/features/cards.feature", feature);
    const [old, visa, amex, invalid, missing] = feature.scenarios;
    expect(executionCase(old!)).toBeUndefined();
    expect(executionCase(invalid!)).toBeUndefined();
    expect(executionCase(missing!)).toBeUndefined();
    expect(moved.at("/old-root/checkout.feature", visa!)).toBeUndefined();
    expect(moved.at("/new-root/features/cards.feature", visa!)).toEqual({ id: "pay-card", example: "visa" });
    expect(moved.at("/new-root/features/cards.feature", amex!)).toEqual({ id: "pay-card", example: "amex" });
    moved.add("/new-root/features/refund.feature", parse([
      "Feature: Refund", "  @SW_CASE_pay-card", "  Scenario: Refund a payment", "    When I refund the payment",
    ]));
    expect(moved.at("/new-root/features/cards.feature", visa!)).toBeUndefined();
    expect(moved.named([{ id: "pay-card" }, { id: "pay-card", example: "visa" }])).toEqual([]);
  });

  it("requires one valid case tag and unique example IDs within an outline", () => {
    const parser = FeatureParser.create(logger);
    const file = "/repo/checkout.feature";
    const feature = parser.parseFeatureContent([
      "Feature: Checkout", "@SW_CASE_bad- @SW_CASE_pay-card", "Scenario: Two case tags", "  Given a card",
      "@SW_CASE_refund", "Scenario Outline: Refund <card>", "  Given a <card>",
      "  Examples:", "    | card | sw_example_id |", "    | Visa | card |", "    | Amex | card |",
      "  Examples:", "    | card |", "    | Gift card |",
      "  Examples:", "    | card | sw_example_id | sw_example_id |", "    | Debit | debit | second |",
    ].join("\n"), { deferExampleSubstitution: true })!;
    const cases = new DefectCases();
    cases.add(file, feature);
    expect(feature.scenarios.every((entry) => cases.at(file, entry) === undefined)).toBe(true);
    expect(cases.named([{ id: "refund" }, { id: "refund", example: "card" }, { id: "unknown" }]))
      .toEqual([{ identity: { id: "refund" }, name: "Refund <card>" }]);
    expect(trackingScope("UPPER", ["SHOP"])).toBeUndefined();
    expect(trackingScope("checkout", [])).toBeUndefined();
    expect(trackingScope("checkout", ["SHOP/A"])).toBeUndefined();
    expect(trackingScope("checkout", ["SHOP", 0] as unknown as string[])).toBeUndefined();
    expect(trackingScope("checkout", Array.from({ length: 13 }, () => "SHOP"))).toBeUndefined();
    expect(associatedCases(scope, [
      "sw2.checkout.refund", "sw1.other-suite.refund", "sw1.checkout.", "sw1.checkout.refund.", "sw1.checkout.refund.visa.extra",
      "sw1.checkout.pay-card.visa", "sw1.checkout.refund",
    ])).toEqual([{ id: "pay-card", example: "visa" }, { id: "refund" }]);
    const stub = parser.parseFeatureContent([
      "Feature: Checkout", "@SW_CASE_stub", "Scenario Outline: Refund <card>", "  Given a <card>",
    ].join("\n"), { deferExampleSubstitution: true })!;
    expect(executionCase(stub.scenarios[0]!)).toBeUndefined();
  });
});

describe("saved issue identity", () => {
  it("uses a valid Jira ID and falls back to the key", () => {
    expect(jiraIssueIdentity({ id: "30500", key: "SHOP-305" })).toBe("30500");
    for (const id of [undefined, "000722", "0", "", { value: "4112" }, "1".repeat(33)]) {
      expect(jiraIssueIdentity({ id, key: "SHOP-305" })).toBe("key:SHOP-305");
    }
  });
});

describe("scoped Jira results", () => {
  it("paginates, deduplicates immutable IDs and rejects out-of-scope results from Jira", async () => {
    const issue = wireIssue();
    const moved = wireIssue("PAY-99");
    const bodies: Array<{ nextPageToken?: string; jql: string }> = [];
    const connection = jira(async (_url, init) => {
      const body = JSON.parse(String(init.body)) as { nextPageToken?: string; jql: string };
      bodies.push(body);
      if (!body.nextPageToken) {
        return Response.json({ issues: [issue, wireIssue("OTHER-4"), { ...issue, id: "not-an-id" }], nextPageToken: "next" });
      }
      return Response.json({ issues: [moved, { ...issue, id: "40000", fields: { ...issue.fields, labels: [] } }], isLast: true });
    });
    const found = await searchTrackedDefects(connection, scope);
    expect(bodies.map(({ nextPageToken }) => nextPageToken)).toEqual([undefined, "next"]);
    expect(found).toMatchObject({ incomplete: true, issues: [{ id: "30500", key: "PAY-99" }] });
    const repeated = jira(async () => Response.json({ issues: [issue], nextPageToken: "same" }));
    expect(await searchTrackedDefects(repeated, scope)).toMatchObject({ incomplete: true, issues: [{ key: "SHOP-305" }] });
    const missing = jira(async () => Response.json({ issues: [moved] }));
    expect(await searchTrackedDefects(missing, scope)).toMatchObject({ incomplete: true });
  });

  it("keeps account and project caches separate, handles an offline restart, and clears on denial", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    try {
      const issue = wireIssue();
      const shared = storage();
      const changed = vi.fn();
      const names = vi.fn().mockResolvedValue(undefined);
      const fresh = new DefectTracking(shared, changed, names);
      const connection = jira(async () => Response.json({ issues: [issue], isLast: true }));
      fresh.connect(connection, scope);
      expect(fresh.state(scope)).toMatchObject({ health: "loading", issues: [] });
      const refreshing = fresh.refresh(connection, scope);
      expect(fresh.refresh(connection, scope)).toBe(refreshing);
      await refreshing;
      expect(fresh.state(scope)).toMatchObject({ health: "ready", issues: [{ key: issue.key }] });
      expect(fresh.matches({ id: "pay-card", example: "visa" })).toHaveLength(1);

      const reopened = new DefectTracking(shared, changed, names);
      const offline = jira(async () => {throw new Error("Jira is offline");});
      reopened.connect(offline, scope);
      expect(reopened.state(scope).issues[0]?.key).toBe(issue.key);
      const retry = reopened.refresh(offline, scope);
      await vi.runAllTimersAsync();
      await retry;
      expect(reopened.state(scope)).toMatchObject({ health: "offline", issues: [{ key: issue.key }] });
      expect(reopened.writable).toBe(false);

      const otherAccount = new DefectTracking(shared, changed, names);
      otherAccount.connect(jira(async () => Response.json({}), "sam@example.com"), scope);
      expect(otherAccount.state(scope).issues).toEqual([]);
      const otherProjects = new DefectTracking(shared, changed, names);
      const subset = trackingScope("checkout", ["SHOP"])!;
      otherProjects.connect(connection, subset);
      expect(otherProjects.state(subset).issues).toEqual([]);
      const anotherSuite = trackingScope("refunds", ["SHOP", "PAY"])!;
      otherProjects.connect(connection, anotherSuite);
      expect(otherProjects.state(anotherSuite).issues).toEqual([]);

      const expired = new DefectTracking(shared, changed, names);
      vi.setSystemTime(Date.now() + 8 * 24 * 60 * 60 * 1000);
      expired.connect(connection, scope);
      expect(expired.state(scope).issues).toEqual([]);

      const denied = jira(async () => new Response(new Uint8Array(256 * 1024 + 1), { status: 403 }));
      await reopened.refresh(denied, scope);
      expect(reopened.state(scope)).toMatchObject({ health: "denied", issues: [] });
      expect(reopened.matches({ id: "pay-card", example: "visa" })).toEqual([]);
      await reopened.reset(true);
      reopened.connect(connection, scope);
      expect(reopened.state(scope)).toMatchObject({ health: "loading", issues: [] });
    } finally {
      vi.useRealTimers();
    }
  });

  it("shows the latest Jira activities and keeps issue detail accessible when the changelog is restricted", async () => {
    const issue = wireIssue();
    const issueWithAttachment = { ...issue, fields: { ...issue.fields, attachment: [
      { filename: "checkout.log", author: { displayName: "Alex" }, created: "2026-10-25T00:00:00Z" }, {},
    ] } };
    const pages: string[] = [];
    const connection = jira(async (url) => {
      const parsed = new URL(url);
      if (!parsed.pathname.endsWith("/changelog")) {return Response.json(issueWithAttachment);}
      const start = parsed.searchParams.get("startAt") ?? "";
      pages.push(start);
      return Response.json({ total: 25, values: start === "0" ? [] : [{
        author: { displayName: "Priya" }, created: version,
        items: [{ field: "status", fromString: "Open", toString: "Done" }, { field: "labels", toString: "other-label" }],
      }] });
    });
    expect(await trackedDefectDetail(connection, scope, issue.id)).toMatchObject({ activity: [
      { text: "Attached checkout.log", author: "Alex" }, { text: "status: Open → Done", author: "Priya" },
    ] });
    expect(pages).toEqual(["0", "5"]);
    const restricted = jira(async (url) => new URL(url).pathname.endsWith("/changelog")
      ? new Response(null, { status: 403 }) : Response.json(issueWithAttachment));
    expect(await trackedDefectDetail(restricted, scope, issue.id)).toMatchObject({
      issue: { key: issue.key }, activity: [{ text: "Attached checkout.log" }],
      notice: expect.stringContaining("change history could not be loaded"),
    });
    await expect(trackedDefectDetail(jira(async () => Response.json(wireIssue("OTHER-1"))), scope, issue.id))
      .rejects.toThrow("outside the configured tracking projects");
    await expect(trackedDefectDetail(jira(async () => Response.json({
      ...issue, fields: { ...issue.fields, labels: ["unrelated"] },
    })), scope, issue.id)).rejects.toThrow("no longer tracked in this suite");
  });

  it("rechecks a tracked transition, accepts an explicit resolution, and reads back the result", async () => {
    const issue = wireIssue();
    const transition = { id: "11", name: "Resolve", to: { id: "2" }, fields: { resolution: {
      required: true, allowedValues: [{ id: "7", name: "Fixed" }, {}, { id: "8", name: "Duplicate" }],
    } } };
    const unsupported = { ...transition, id: "12", name: "Escalate", fields: { customfield_1111: { required: true } } };
    const bodies: unknown[] = [];
    let loseResponse = true;
    let refuse = false;
    const connection = jira(async (url, init) => {
      if (!new URL(url).pathname.endsWith("/transitions")) {return Response.json(issue);}
      if (init.method !== "POST") {return Response.json({ transitions: [transition, unsupported, {}, { ...transition, isAvailable: false }] });}
      bodies.push(JSON.parse(String(init.body)) as unknown);
      if (refuse) {return new Response(null, { status: 403 });}
      issue.fields.status = { id: "2", name: "Done", statusCategory: { key: "done" } };
      issue.fields.resolution = { name: "Fixed" };
      issue.fields.updated = "2026-10-26T00:00:00Z";
      if (loseResponse) {throw new Error("Connection closed after the write");}
      return new Response(null, { status: 204 });
    });
    const review = await reviewDefectTransitions(connection, scope, issue.id);
    const [choice, fallback] = review.transitions;
    const settle = vi.fn().mockResolvedValue(undefined);
    const reserve = vi.fn().mockResolvedValue(settle);
    expect(fallback?.supported).toBe(false);
    await expect(applyDefectTransition(connection, scope, review, fallback!, undefined, reserve)).rejects.toThrow("Open the issue in Jira");
    await expect(applyDefectTransition(connection, scope, review, choice!, undefined, reserve)).rejects.toThrow("Open the issue in Jira");
    expect(reserve).not.toHaveBeenCalled();

    issue.fields.updated = "2026-10-25T00:00:00Z";
    issue.fields.status.name = "In Progress";
    await expect(applyDefectTransition(connection, scope, review, choice!, choice?.resolutions[0], reserve))
      .rejects.toThrow("Jira now shows In Progress");
    expect(bodies).toEqual([]);

    const fresh = await reviewDefectTransitions(connection, scope, issue.id);
    const applied = await applyDefectTransition(connection, scope, fresh, choice!, choice?.resolutions[0], reserve);
    expect(applied).toMatchObject({ status: "Done", resolution: "Fixed", done: true });
    expect(bodies).toEqual([{ transition: { id: "11" }, fields: { resolution: { id: "7" } } }]);
    expect(settle).toHaveBeenCalledOnce();

    const resolved = await reviewDefectTransitions(connection, scope, issue.id);
    await expect(applyDefectTransition(connection, scope, resolved, choice!, choice?.resolutions[0], reserve))
      .rejects.toThrow("Check the previous transition");
    expect(settle).toHaveBeenCalledOnce();
    loseResponse = false;
    refuse = true;
    await expect(applyDefectTransition(connection, scope, resolved, choice!, choice?.resolutions[0], reserve))
      .rejects.toThrow("Jira denied access");
    expect(settle).toHaveBeenCalledTimes(2);
  });

  it("releases the receipt of a transition that never reached Jira", async () => {
    const issue = wireIssue();
    const connection = jira(async (url, init) => {
      if (init.method === "POST") {throw new TypeError("fetch failed", { cause: Object.assign(new Error("getaddrinfo"), { code: "ENOTFOUND", syscall: "getaddrinfo" }) });}
      return new URL(url).pathname.endsWith("/transitions")
        ? Response.json({ transitions: [{ id: "11", to: { id: "2" }, name: "Resolve", fields: {} }] }) : Response.json(issue);
    });
    const review = await reviewDefectTransitions(connection, scope, issue.id);
    const settle = vi.fn().mockResolvedValue(undefined);
    await expect(applyDefectTransition(connection, scope, review, review.transitions[0]!, undefined, async () => settle))
      .rejects.toThrow("Could not reach Jira, so the change was not sent.");
    expect(settle).toHaveBeenCalledOnce();
  });

  it("does not dispatch a transition after cancellation while writing its receipt", async () => {
    const issue = wireIssue();
    const controller = new AbortController();
    const fetch = vi.fn<FetchLike>().mockImplementation(async (url) => new URL(url).pathname.endsWith("/transitions")
      ? Response.json({ transitions: [{ id: "11", to: { id: "2" }, name: "Resolve", fields: {} }] })
      : Response.json(issue));
    const connection = { ...jira(fetch), signal: controller.signal };
    const review = await reviewDefectTransitions(connection, scope, issue.id);
    const settled = vi.fn().mockResolvedValue(undefined);
    await expect(applyDefectTransition(connection, scope, review, review.transitions[0]!, undefined, async () => {
      controller.abort();
      return settled;
    })).rejects.toMatchObject({ name: "AbortError" });
    expect(settled).toHaveBeenCalledOnce();
    expect(fetch.mock.calls.every(([, init]) => init.method === "GET")).toBe(true);
  });
});

describe("selected failure tracking", () => {
  it("ignores an older selection lookup after a fresh create check reveals a teammate's issue", async () => {
    const fixture = wireIssue();
    const issue = { ...fixture, id: "30000", key: "SHOP-300" };
    let release!: (response: Response) => void;
    const pending = new Promise<Response>((resolve) => {release = resolve;});
    const state = storage();
    await state.update("specwright.defects.tab", "tracked");
    const config = makeConfig();
    vi.spyOn(config, "defectsSuiteId", "get").mockReturnValue("checkout");
    vi.spyOn(config, "defectsProjects", "get").mockReturnValue(["SHOP"]);
    const messages: DefectsHostMessage[] = [];
    const team = new DefectsTeamPanel(state as Memento, config, { list: () => [] } as unknown as DefectHistory,
      (message) => messages.push(message), () => Promise.resolve(undefined));
    let selectionReads = 0;
    const fetch = vi.fn<FetchLike>().mockImplementation(async (_url, init) => {
      const body = String(init.body);
      if (body.includes("sw1.checkout.pay-card.visa") && ++selectionReads === 1) {return pending;}
      return Response.json({ isLast: true, issues: body.includes("sw1.checkout.pay-card.visa") ? [fixture, issue] : [issue] });
    });
    const target = { runId: "run-1", failureId: "failure-1" };
    const failure = { teamCase: { suite: "checkout", identity: { id: "pay-card", example: "visa" } } } as CapturedFailure;
    team.bind();
    team.ready();
    expect(messages.at(-1)).toEqual({ type: "trackingTab", tab: "tracked" });
    const requestLogger = Logger.create();
    team.connect({ ...jira(fetch), logger: requestLogger });
    await vi.waitFor(() => expect(messages.some((message) => message.type === "tracking" && message.tracking?.health === "ready")).toBe(true));
    team.select(target, failure);
    expect(await team.beforeCreate(target, failure)).toBe(false);
    const selectedRequest = fetch.mock.calls.find(([, init]) => String(init.body).includes("sw1.checkout.pay-card.visa"));
    expect(selectedRequest?.[1].signal?.aborted).toBe(true);
    const display = messages.filter((message) => message.type === "associated").at(-1);
    expect(display).toMatchObject({ issues: [{ key: "SHOP-305" }, { key: "SHOP-300" }] });
    const count = messages.filter((message) => message.type === "associated").length;
    let cancelled!: () => void;
    const discarded = new Promise<void>((resolve) => {cancelled = resolve;});
    release(new Response(new ReadableStream({
      start(controller) {controller.enqueue(new TextEncoder().encode(JSON.stringify({ issues: [issue], isLast: true })));},
      cancel: cancelled,
    })));
    await discarded;
    await new Promise<void>((resolve) => {setImmediate(resolve);});
    expect(messages.filter((message) => message.type === "associated")).toHaveLength(count);
    expect(await team.beforeCreate(target, failure)).toBe(true);
    expect(messages.filter((message) => message.type === "associated").at(-1)).toMatchObject({ issues: [{ key: "SHOP-305" }, { key: "SHOP-300" }] });
  });
});

describe("tracked issue actions", () => {
  function editor(fetch: FetchLike) {
    const config = makeConfig();
    const suite = vi.spyOn(config, "defectsSuiteId", "get").mockReturnValue("checkout");
    const projects = vi.spyOn(config, "defectsProjects", "get").mockReturnValue(["SHOP"]);
    const state = storage();
    const messages: DefectsHostMessage[] = [];
    const connection = jira(fetch);
    const panel = new DefectsTeamPanel(state as Memento, config, { list: () => [] } as unknown as DefectHistory,
      (message) => messages.push(message), () => Promise.resolve(undefined));
    const tracking = () => messages.filter((message) => message.type === "tracking").at(-1)?.tracking;
    const status = () => messages.filter((message) => message.type === "status").at(-1);
    const ready = async () => {
      panel.bind();
      panel.ready();
      panel.connect(connection);
      await vi.waitFor(() => expect(tracking()?.health).toBe("ready"));
    };
    const receive = (type: "trackedIssue" | "openTrackedIssue" | "transitionIssue", id = "30500", epoch = tracking()?.epoch ?? 1) =>
      panel.receive({ type, id, epoch }, connection.signal);
    return { panel, receive, ready, status, tracking, state, connection, messages, suite, projects };
  }

  it("confirms a resolution, displays read-back, and offers Jira for unsupported transitions", async () => {
    const issue = wireIssue();
    issue.fields.status.id = "01";
    const bodies: unknown[] = [];
    const required = { resolution: { required: true, allowedValues: [{ id: "0", name: "Fixed" }] } };
    let fields: object = required;
    let addTransitions = true;
    const view = editor(async (url, init) => {
      const route = new URL(url).pathname;
      if (route.endsWith("/search/jql")) {return Response.json({ issues: [issue], isLast: true });}
      if (route.endsWith("/changelog")) {return Response.json({ values: [] });}
      if (!route.endsWith("/transitions")) {return Response.json(issue);}
      if (init.method !== "POST") {return Response.json({ transitions: addTransitions ? [{ id: "011", name: "Resolve", to: { id: "02" }, fields }] : [] });}
      bodies.push(JSON.parse(String(init.body)) as unknown);
      issue.fields.status = { id: "02", name: "Resolved", statusCategory: { key: "done" } };
      issue.fields.resolution = { name: "Fixed" };
      issue.fields.updated = "2026-10-25T00:00:00Z";
      return new Response(null, { status: 204 });
    });
    const choose = vi.spyOn(vscode.window, "showQuickPick").mockImplementation(async (items) => (await items)[0] as never);
    const confirm = vi.spyOn(vscode.window, "showWarningMessage").mockResolvedValue("Update status" as never);
    const external = vi.spyOn(vscode.env, "openExternal").mockResolvedValue(true);
    try {
      await view.ready();
      await view.panel.receive({ type: "trackingTab", tab: "tracked" }, view.connection.signal);
      expect(view.state.get("specwright.defects.tab")).toBe("tracked");
      await view.receive("trackedIssue", "90000");
      await view.receive("transitionIssue", issue.id, -1);
      await view.receive("openTrackedIssue");
      expect(external.mock.calls[0]?.[0]?.toString()).toBe("https://checkout.atlassian.net/browse/SHOP-305");
      await view.receive("transitionIssue");
      expect(bodies).toEqual([{ transition: { id: "011" }, fields: { resolution: { id: "0" } } }]);
      expect(view.status()).toMatchObject({ text: "SHOP-305 · Resolved", busy: false });
      expect(view.tracking()?.issues[0]).toMatchObject({ status: "Resolved", resolution: "Fixed", done: true });

      fields = { customfield_1002: { required: true } };
      await view.receive("transitionIssue");
      expect(external).toHaveBeenCalledTimes(2);
      expect(bodies).toHaveLength(1);
      addTransitions = false;
      await view.receive("transitionIssue");
      expect(view.status()?.text).toContain("no available transitions");

      addTransitions = true;
      fields = required;
      choose.mockResolvedValueOnce(undefined);
      await view.receive("transitionIssue");
      choose.mockImplementationOnce(async (items) => (await items)[0] as never).mockResolvedValueOnce(undefined);
      await view.receive("transitionIssue");
      confirm.mockResolvedValueOnce(undefined);
      await view.receive("transitionIssue");
      expect(bodies).toHaveLength(1);
      await view.panel.reset(true);
      await view.receive("openTrackedIssue");
      expect(external).toHaveBeenCalledTimes(2);
    } finally {
      await view.panel.reset(false);
      for (const spy of [choose, confirm, external]) {spy.mockRestore();}
    }
  });

  it("does not replay a lost transition and requires explicit reconciliation", async () => {
    const issue = wireIssue();
    const writes: unknown[] = [];
    let commit = false;
    const view = editor(async (url, init) => {
      const route = new URL(url).pathname;
      if (route.endsWith("/search/jql")) {return Response.json({ issues: [issue], isLast: true });}
      if (!route.endsWith("/transitions")) {return Response.json(issue);}
      if (init.method !== "POST") {return Response.json({ transitions: [{ id: "13", name: "Resolve", to: { id: "2" }, fields: {} }] });}
      writes.push(JSON.parse(String(init.body)) as unknown);
      if (commit) {
        issue.fields.status = { id: "2", name: "Done", statusCategory: { key: "done" } };
        issue.fields.updated = "2026-10-25T00:00:00Z";
      }
      throw new Error("Transport closed");
    });
    const choose = vi.spyOn(vscode.window, "showQuickPick").mockImplementation(async (items) => (await items)[0] as never);
    const confirm = vi.spyOn(vscode.window, "showWarningMessage");
    const external = vi.spyOn(vscode.env, "openExternal").mockResolvedValue(true);
    try {
      await view.ready();
      confirm.mockResolvedValueOnce("Update status" as never);
      await expect(view.receive("transitionIssue")).rejects.toThrow("Check the previous transition");
      expect(writes).toHaveLength(1);
      await vi.waitFor(() => expect(view.tracking()?.health).toBe("ready"));

      confirm.mockResolvedValueOnce("Open in Jira" as never);
      await view.receive("transitionIssue");
      expect(external).toHaveBeenCalledOnce();
      issue.fields.updated = "2026-10-26T00:00:00Z";
      confirm.mockResolvedValueOnce(undefined);
      await view.receive("transitionIssue");
      confirm.mockResolvedValueOnce("I checked Jira" as never);
      await view.receive("transitionIssue");
      expect(view.status()?.text).toContain("Previous action reviewed");
      expect(writes).toHaveLength(1);

      commit = true;
      confirm.mockResolvedValueOnce("Update status" as never);
      await view.receive("transitionIssue");
      expect(view.tracking()?.issues[0]?.status).toBe("Done");
      expect(writes).toEqual([{ transition: { id: "13" } }, { transition: { id: "13" } }]);
    } finally {
      await view.panel.reset(false);
      for (const spy of [choose, confirm, external]) {spy.mockRestore();}
    }
  });

  it("reconciles a padded saved transition for the same Jira issue before sending another write", async () => {
    const issue = wireIssue();
    issue.id = "722";
    const writes: string[] = [];
    const view = editor(async (url, init) => {
      const route = new URL(url).pathname;
      if (route.endsWith("/search/jql")) {return Response.json({ issues: [issue], isLast: true });}
      if (!route.endsWith("/transitions")) {return Response.json(issue);}
      if (init.method !== "POST") {return Response.json({ transitions: [{ id: "13", name: "Resolve", to: { id: "2" }, fields: {} }] });}
      writes.push(route);
      issue.fields.status = { id: "2", name: "Done", statusCategory: { key: "done" } };
      issue.fields.updated = "2026-10-25T00:00:00Z";
      return new Response(null, { status: 204 });
    });
    const choose = vi.spyOn(vscode.window, "showQuickPick").mockImplementation(async (items) => (await items)[0] as never);
    const confirm = vi.spyOn(vscode.window, "showWarningMessage").mockResolvedValue(undefined);
    const external = vi.spyOn(vscode.env, "openExternal").mockResolvedValue(true);
    const receipts = "specwright.defects.transitions.v1";
    const prefix = `${view.connection.site}/`;
    const legacyKey = `${prefix}000722`;
    const receipt = { version: `${issue.fields.status.id}:${issue.fields.updated}`, destination: "1" };
    const unrelated = { [`${prefix}000`]: receipt, [`${prefix}000723`]: receipt, "another.atlassian.net/000722": receipt };
    try {
      await view.ready();
      await view.state.update(receipts, { ...unrelated, [legacyKey]: receipt });
      const update = () => view.receive("transitionIssue", issue.id);
      confirm.mockResolvedValueOnce("Open in Jira" as never);
      await update();
      expect(external.mock.calls[0]?.[0]?.toString()).toBe(`https://${view.connection.site}/browse/${issue.key}`);
      expect(view.state.get(receipts)).toEqual({ ...unrelated, [legacyKey]: receipt });
      expect(choose).not.toHaveBeenCalled();
      expect(writes).toEqual([]);

      issue.fields.updated = "2026-10-26T00:00:00Z";
      confirm.mockResolvedValueOnce("I checked Jira" as never);
      await update();
      expect(view.status()?.text).toContain("Previous action reviewed");
      expect(view.state.get(receipts)).toEqual(unrelated);
      expect(writes).toEqual([]);
      expect(choose).not.toHaveBeenCalled();

      confirm.mockResolvedValueOnce("Update status" as never);
      await update();
      expect(writes).toEqual(["/rest/api/3/issue/722/transitions"]);
      expect(view.tracking()?.issues[0]?.status).toBe("Done");
      expect(view.state.get(receipts)).toEqual(unrelated);
    } finally {
      await view.panel.reset(false);
      for (const spy of [choose, confirm, external]) {spy.mockRestore();}
    }
  });

  it("reconciles a status that Jira had already updated and never replays the action on review", async () => {
    const issue = wireIssue();
    issue.fields.status.id = "2";
    issue.fields.status.name = "Done";
    issue.fields.resolution.name = "Fixed";
    issue.fields.updated = "2026-10-25T00:00:00Z";
    const fetch = vi.fn<FetchLike>().mockImplementation(async (url) => {
      const route = new URL(url).pathname;
      if (route.endsWith("/search/jql")) {return Response.json({ issues: [issue], isLast: true });}
      if (route.endsWith("/transitions")) {return Response.json({ transitions: [{ id: "13", name: "Reopen", to: { id: "1" }, fields: {} }] });}
      return Response.json(issue);
    });
    const view = editor(fetch);
    const confirm = vi.spyOn(vscode.window, "showWarningMessage");
    const choose = vi.spyOn(vscode.window, "showQuickPick").mockResolvedValue(undefined);
    const key = `${view.connection.site}/${issue.id}`;
    try {
      await view.ready();
      await view.state.update("specwright.defects.transitions.v1", {
        [key]: { version: `1:${version}`, destination: "2", resolution: "Fixed" },
      });
      await view.receive("transitionIssue");
      expect(view.state.get("specwright.defects.transitions.v1")).toEqual({});
      expect(confirm).not.toHaveBeenCalled();
      expect(choose).toHaveBeenCalledOnce();
      expect(fetch.mock.calls.filter(([url, init]) => url.includes("transitions") && init.method === "POST")).toHaveLength(0);
      await view.state.update("specwright.defects.transitions.v1", Object.fromEntries(
        Array.from({ length: 30 }, (_, index) => [`checkout.atlassian.net/${index}`, { version }]),
      ));
      choose.mockImplementationOnce(async (items) => (await items)[0] as never);
      confirm.mockResolvedValueOnce("Update status" as never);
      await expect(view.receive("transitionIssue")).rejects.toThrow("Check outstanding transition outcomes");
      expect(fetch.mock.calls.some(([url, init]) => url.includes("transitions") && init.method === "POST")).toBe(false);
    } finally {
      confirm.mockRestore();
      choose.mockRestore();
      await view.panel.reset(false);
    }
  });

  it("cancels the pending workflow when the panel closes before confirmation", async () => {
    const issue = wireIssue();
    const fetch = vi.fn<FetchLike>().mockImplementation(async (url) => {
      const route = new URL(url).pathname;
      if (route.endsWith("/search/jql")) {return Response.json({ issues: [issue], isLast: true });}
      if (route.endsWith("/transitions")) {return Response.json({ transitions: [{ id: "11", name: "Resolve", to: { id: "2" }, fields: {} }] });}
      return Response.json(issue);
    });
    const view = editor(fetch);
    const picking = deferred<void>();
    const release = deferred<void>();
    const panelSignal = new AbortController();
    const choose = vi.spyOn(vscode.window, "showQuickPick").mockImplementation(async (items) => {
      picking.resolve();
      await release.promise;
      return (await items)[0] as never;
    });
    const confirm = vi.spyOn(vscode.window, "showWarningMessage");
    try {
      await view.ready();
      const deciding = view.panel.receive({ type: "transitionIssue", id: issue.id, epoch: view.tracking()!.epoch }, panelSignal.signal);
      await picking.promise;
      panelSignal.abort();
      await view.panel.reset(false);
      release.resolve();
      await deciding;
      expect(confirm).not.toHaveBeenCalled();
      expect(fetch.mock.calls.some(([url, init]) => url.includes("transitions") && init.method === "POST")).toBe(false);
      expect(view.messages.at(-1)).toMatchObject({ type: "tracking", tracking: { health: "disconnected" } });
    } finally {
      release.resolve();
      for (const spy of [choose, confirm]) {spy.mockRestore();}
    }
  });

  it("shows cached metadata during reconnect and ignores the search that belongs to a closed session", async () => {
    const issue = wireIssue();
    const original = deferred<Response>();
    let hold = false;
    let activeSignal: AbortSignal | null | undefined;
    const fetch = vi.fn<FetchLike>().mockImplementation(async (_url, init) => {
      if (!hold) {return Response.json({ issues: [issue], isLast: true });}
      activeSignal = init.signal;
      return original.promise;
    });
    const view = editor(fetch);
    await view.ready();
    await view.panel.settled();
    await view.panel.reset(false);
    hold = true;
    view.panel.connect(view.connection);
    await view.receive("trackedIssue");
    expect(view.messages.filter((message) => message.type === "trackedDetail").at(-1)).toMatchObject({ issue: { key: issue.key } });
    expect(fetch).toHaveBeenCalledTimes(2);
    await view.panel.reset(false);
    expect(activeSignal?.aborted).toBe(true);
    original.resolve(Response.json({ issues: [issue], isLast: true }));
    await original.promise;
    await new Promise<void>((resolve) => {setImmediate(resolve);});
    expect(view.tracking()).toMatchObject({ health: "disconnected", issues: [] });
    view.projects.mockReturnValue([]);
    view.panel.connect(view.connection);
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("clears the selected issue when it disappears from its project, and never uses a case from another suite", async () => {
    const issue = wireIssue();
    let removed = false;
    let issueRefusal: number | undefined;
    let unavailable = false;
    const view = editor(async (url, init) => {
      const route = new URL(url).pathname;
      if (route.endsWith("/search/jql")) {
        const jql = String(init.body);
        if (jql.includes("sw1.checkout.pay-card.visa")) {
          if (unavailable) {return new Response(null, { status: 400 });}
          return Response.json({ issues: [], isLast: true });
        }
        return Response.json({ issues: [issue], isLast: true });
      }
      if (removed) {return new Response(null, { status: 404 });}
      if (issueRefusal) {return new Response(null, { status: issueRefusal });}
      return Response.json(issue);
    });
    const target = { runId: "run-1", failureId: "failure-1" };
    const without = { teamCase: { suite: "refunds", identity: { id: "pay-card", example: "visa" } } } as CapturedFailure;
    const withCase = { teamCase: { ...without.teamCase, suite: "checkout" } } as CapturedFailure;
    const associated = () => view.messages.filter((message) => message.type === "associated").at(-1);
    await view.ready();
    view.panel.select(target, without);
    expect(associated()?.notice).toContain("no unique case and example ID");
    expect(await view.panel.beforeCreate(target, without)).toBe(true);
    expect(() => view.panel.contribution({ ...target, issue: "SHOP-305", issueId: "30500", epoch: view.tracking()!.epoch }))
      .toThrow("Select an associated issue");

    view.panel.select(target, withCase);
    await vi.waitFor(() => expect(associated()?.notice).toContain("no associated defects"));
    unavailable = true;
    expect(await view.panel.beforeCreate(target, withCase)).toBe(true);
    expect(associated()?.notice).toContain("check is unavailable");
    view.panel.select(target, withCase);
    await vi.waitFor(() => expect(associated()?.notice).toContain("check is unavailable"));

    removed = true;
    await view.receive("trackedIssue");
    await vi.waitFor(() => expect(view.tracking()?.issues).toHaveLength(0));
    expect(view.status()?.text).toContain("outside the tracking scope");
    removed = false;
    await view.panel.receive({ type: "trackingRefresh" }, view.connection.signal);
    await vi.waitFor(() => expect(view.tracking()?.issues).toHaveLength(1));
    issueRefusal = 400;
    await view.receive("trackedIssue");
    await vi.waitFor(() => expect(view.messages.filter((message) => message.type === "trackedDetail").at(-1)?.notice)
      .toContain("Jira activity could not be loaded"));
    issueRefusal = 403;
    await view.receive("trackedIssue");
    await vi.waitFor(() => expect(view.tracking()).toMatchObject({ health: "denied", issues: [] }));
    view.projects.mockReturnValue([]);
    await view.panel.reset(true);
    expect(view.messages.at(-1)).toMatchObject({ type: "tracking", configError: true });
    view.panel.select(target, withCase);
    expect(await view.panel.beforeCreate(target, withCase)).toBe(true);
  });

  it("keeps an association with an issue that carries more than 30 case labels after a refresh", async () => {
    const fixture = wireIssue();
    fixture.fields.labels = ["sw-checkout", ...Array.from({ length: 35 }, (_, index) => `sw1.checkout.case-${index}`)];
    let suiteReads = 0;
    const view = editor(async (_url, init) => {
      if (!String(init.body).includes("sw1.checkout.")) {suiteReads += 1;}
      return Response.json({ issues: [fixture], isLast: true });
    });
    const target = { runId: "run-1", failureId: "failure-1" };
    await view.ready();
    view.panel.select(target, { teamCase: { suite: "checkout", identity: { id: "case-34" } } } as CapturedFailure);
    const associated = () => view.messages.filter((message) => message.type === "associated");
    await vi.waitFor(() => expect(associated().at(-1)).toMatchObject({ issues: [{ key: "SHOP-305" }], notice: "" }));
    const count = associated().length;
    await view.panel.receive({ type: "trackingRefresh" }, view.connection.signal);
    await vi.waitFor(() => expect(associated().length).toBeGreaterThan(count));
    expect(suiteReads).toBe(2);
    expect(view.panel.contribution({ ...target, issue: "SHOP-305", issueId: "30500", epoch: view.tracking()!.epoch })).toBe("30500");
  });

  it("rejects contradictory fresh issue IDs and removes superseded case associations", async () => {
    const original = wireIssue();
    const replacement = { ...original, id: "1234567890123456789012345678901",
      fields: { ...original.fields, labels: ["sw-checkout"] } };
    const other = { ...original, id: "309", key: "SHOP-309" };
    let issues = [original, other];
    let isLast = true;
    const view = editor(async () => Response.json({ issues, isLast }));
    const target = { runId: "run-1", failureId: "failure-1" };
    const failure = { teamCase: { suite: "checkout", identity: { id: "pay-card", example: "visa" } } } as CapturedFailure;
    const associated = () => view.messages.filter((message) => message.type === "associated").at(-1);
    const request = () => ({ ...target, issue: original.key, issueId: original.id, epoch: view.tracking()!.epoch });
    const refresh = async () => {
      const before = associated();
      await view.panel.receive({ type: "trackingRefresh" }, view.connection.signal);
      await vi.waitFor(() => expect(associated()).not.toBe(before));
    };
    try {
      await view.ready();
      view.panel.select(target, failure);
      await vi.waitFor(() => expect(associated()).toMatchObject({ notice: "", issues: [{ id: original.id }, { id: other.id }] }));
      expect(view.panel.contribution(request())).toBe(original.id);

      isLast = false;
      issues = [replacement, other];
      await refresh();
      expect(associated()?.issues.map(({ id }) => id)).toEqual([other.id]);
      expect(view.tracking()?.issues.map(({ id }) => id)).toEqual([replacement.id, other.id]);
      expect(() => view.panel.contribution(request())).toThrow("Select an associated issue");

      isLast = true;
      issues = [replacement, original, other];
      await refresh();
      expect(view.tracking()).toMatchObject({ incomplete: true, issues: [{ id: other.id }] });
      expect(associated()?.issues.map(({ id }) => id)).toEqual([other.id]);
      expect(() => view.panel.contribution(request())).toThrow("Select an associated issue");
      expect(view.panel.contribution({ ...request(), issue: other.key, issueId: other.id })).toBe(other.id);
    } finally {
      await view.panel.reset(false);
    }
  });

  it("uses cached matches for the selected case and clears them immediately when Jira denies access", async () => {
    const fixture = wireIssue();
    let response = 0;
    const view = editor(async (_url, init) => {
      const jql = String(init.body);
      if (!jql.includes("sw1.checkout.pay-card.visa")) {return Response.json({ issues: [fixture], isLast: true });}
      response += 1;
      return response < 3 ? Response.json({ issues: [fixture] }) : new Response(null, { status: 401 });
    });
    const target = { runId: "run-1", failureId: "failure-1" };
    const failure = { teamCase: { suite: "checkout", identity: { id: "pay-card", example: "visa" } } } as CapturedFailure;
    const associated = () => view.messages.filter((message) => message.type === "associated").at(-1);
    view.panel.bind();
    view.panel.select(target, failure);
    expect(associated()?.notice).toContain("Connect Jira Cloud");
    await view.ready();
    view.panel.select(target, failure);
    expect(associated()?.notice).toContain("Checking Jira");
    expect(associated()?.issues).toHaveLength(1);
    await vi.waitFor(() => expect(associated()?.notice).toContain("incomplete list"));
    expect(await view.panel.beforeCreate(target, failure)).toBe(true);
    expect(associated()?.notice).toContain("incomplete list");
    await expect(view.panel.beforeCreate(target, failure)).rejects.toThrow("Jira authentication failed");
    expect(view.tracking()).toMatchObject({ health: "denied", issues: [] });
    expect(() => view.panel.admit(view.tracking()?.epoch)).toThrow("Refresh the Jira connection");
    await view.panel.receive({ type: "trackingRefresh" }, view.connection.signal);
    await vi.waitFor(() => expect(view.tracking()?.health).toBe("ready"));
    view.panel.select(target, failure);
    await vi.waitFor(() => expect(associated()).toMatchObject({ notice: "Jira denied access to associated defects.", issues: [] }));
  });
});

describe("tracked defect message admission", () => {
  it.each([
    { type: "trackingTab", tab: "other" },
    { type: "trackedIssue", id: 30500, epoch: 1 },
    { type: "trackedIssue", id: "SHOP-305", epoch: 1 },
    { type: "openTrackedIssue", id: "0", epoch: 1 },
    { type: "openTrackedIssue", id: "01", epoch: 1 },
    { type: "openTrackedIssue", id: "1".repeat(33), epoch: 1 },
    { type: "openTrackedIssue", id: "１", epoch: 1 },
    { type: "transitionIssue", id: "30500", epoch: 0 },
    { type: "transitionIssue", id: "30500", epoch: 1.2 },
    { type: "contribute", runId: "run", failureId: "failure", site: "checkout.atlassian.net", submissionId: 8, issue: null, evidenceIds: [] },
    { type: "share", runId: "run", failureId: "failure", site: "checkout.atlassian.net", submissionId: "8", evidenceIds: [] },
  ])("ignores a malformed message $type", (message) => {
    expect(parseDefectsClientMessage(message)).toBeUndefined();
  });
});

describe("tracking resource and recovery boundaries", () => {
  it("reuses an unchanged case inventory and rechecks exact targets and duplicate owners after edits", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "specwright-case-reuse-"));
    const checkout = vscode.Uri.file(path.join(root, "checkout.feature"));
    const refunds = vscode.Uri.file(path.join(root, "refund.feature"));
    const find = vi.spyOn(vscode.workspace, "findFiles").mockResolvedValue([checkout, refunds]);
    const folder = vi.spyOn(vscode.workspace, "getWorkspaceFolder").mockReturnValue({ uri: vscode.Uri.file(root), index: 0, name: "checkout" });
    const parser = FeatureParser.create(logger);
    const parseContent = parser.parseFeatureContent.bind(parser);
    const parse = vi.spyOn(parser, "parseFeatureContent");
    const access = vi.spyOn(fs, "access");
    const identity = { id: "pay-card" };
    const checkoutText = "Feature: Checkout\n@SW_CASE_pay-card\nScenario: Pay with Visa\n  Given a saved card";
    try {
      await fs.writeFile(checkout.fsPath, checkoutText);
      await fs.writeFile(refunds.fsPath, "Feature: Refunds\n@SW_CASE_refund\nScenario: Refund a charge\n  Given a payment");
      const first = await readDefectCases(parser);
      expect(first.exact(identity)).toMatchObject({
        scenario: { filePath: normalizePathKey(checkout.fsPath), line: 3, name: "Pay with Visa" },
        sourceVersion: await readFileVersion(checkout.fsPath),
      });

      find.mockResolvedValue([refunds, checkout]);
      const repeated = await readDefectCases(parser);
      expect(repeated.exact(identity)).toEqual(first.exact(identity));
      expect(parse).toHaveBeenCalledTimes(2);
      expect(find).toHaveBeenCalledTimes(2);
      const exact = repeated.exact(identity)!;
      expect(Reflect.set(exact, "sourceVersion", "stale")).toBe(false);
      expect(Reflect.set(exact.scenario, "line", 99)).toBe(false);
      expect(() => repeated.add(checkout.fsPath, parse.mock.results[0]?.value)).toThrow("case inventory is complete");

      access.mockRejectedValueOnce(new Error("Permission denied"));
      const unreadable = await readDefectCases(parser);
      expect(unreadable.incomplete).toContain("refund.feature");
      expect(unreadable.exact(identity)).toBeUndefined();
      expect((await readDefectCases(parser)).exact(identity)).toEqual(exact);

      const replacement = path.join(root, "replacement.txt");
      await fs.writeFile(replacement, checkoutText.replace("Visa", "Amex"));
      await fs.rename(replacement, checkout.fsPath);
      const replaced = await readDefectCases(parser);
      expect(replaced.exact(identity)).toMatchObject({
        scenario: { name: "Pay with Amex" }, sourceVersion: await readFileVersion(checkout.fsPath),
      });
      expect(replaced.exact(identity)?.sourceVersion).not.toBe(first.exact(identity)?.sourceVersion);

      const duplicate = vscode.Uri.file(path.join(root, "duplicate.feature"));
      await fs.writeFile(duplicate.fsPath, checkoutText);
      find.mockResolvedValue([refunds, checkout, duplicate]);
      parse.mockImplementationOnce(parseContent).mockImplementationOnce(parseContent).mockReturnValueOnce(null);
      const incomplete = await readDefectCases(parser);
      const ambiguous = await readDefectCases(parser);
      expect.soft(incomplete).toMatchObject({ incomplete: expect.stringContaining("duplicate.feature") });
      expect.soft(incomplete.exact(identity)).toBeUndefined();
      expect(ambiguous.incomplete).toBeUndefined();
      expect(ambiguous.exact(identity)).toBeUndefined();
      expect(ambiguous.named([identity])).toEqual([]);

      await fs.rm(duplicate.fsPath);
      find.mockResolvedValue([refunds, checkout]);
      expect((await readDefectCases(parser)).exact(identity)?.scenario.name).toBe("Pay with Amex");
      if (process.platform !== "win32") {
        const moved = path.join(root, "checkout.txt");
        await fs.rename(checkout.fsPath, moved);
        await fs.symlink(moved, checkout.fsPath);
        const unsafe = await readDefectCases(parser);
        expect(unsafe.incomplete).toContain("symbolic link");
        expect(unsafe.exact(identity)).toBeUndefined();
      }
    } finally {
      for (const spy of [find, folder, parse, access]) {spy.mockRestore();}
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("uses bounded repository discovery and preserves manual reporting when inventory is incomplete", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "specwright-case-index-"));
    const noTags = vscode.Uri.file(path.join(root, "plain.feature"));
    const tooLarge = vscode.Uri.file(path.join(root, "large.feature"));
    const missing = vscode.Uri.file(path.join(root, "missing.feature"));
    const find = vi.spyOn(vscode.workspace, "findFiles");
    const folder = vi.spyOn(vscode.workspace, "getWorkspaceFolder").mockReturnValue({
      name: "checkout", index: 0, uri: vscode.Uri.file(root),
    });
    const parser = FeatureParser.create(logger);
    const parse = vi.spyOn(parser, "parseFeatureContent");
    const read = vi.spyOn(nodeEvidenceFs, "read");
    try {
      await fs.writeFile(noTags.fsPath, "Feature: Checkout\nScenario: Pay by card");
      await fs.writeFile(tooLarge.fsPath, " ".repeat(300 * 1024));
      find.mockResolvedValueOnce([noTags]).mockResolvedValueOnce([tooLarge]).mockResolvedValueOnce([missing])
        .mockResolvedValueOnce(Array.from({ length: 2001 }, () => noTags));
      expect(await readDefectCases(parser)).toBeInstanceOf(DefectCases);
      expect(parse).not.toHaveBeenCalled();
      await expect(readDefectCases(parser)).resolves.toMatchObject({ incomplete: expect.stringContaining("large.feature exceeds 256 KiB") });
      await expect(readDefectCases(parser)).resolves.toMatchObject({ incomplete: expect.stringContaining("missing.feature") });
      await expect(readDefectCases(parser)).resolves.toMatchObject({ incomplete: expect.stringContaining("2,000 feature files") });
      const controller = new AbortController();
      controller.abort();
      await expect(readDefectCases(parser, controller.signal)).rejects.toMatchObject({ name: "AbortError" });
      expect(find).toHaveBeenCalledTimes(4);

      await fs.appendFile(noTags.fsPath, "\n  Given a stored card");
      read.mockRejectedValueOnce(new Error("Source changed while reading"));
      find.mockResolvedValueOnce([noTags]);
      await expect(readDefectCases(parser)).resolves.toMatchObject({ incomplete: expect.stringContaining("plain.feature") });
      find.mockResolvedValueOnce([noTags]);
      await expect(readDefectCases(parser)).resolves.toMatchObject({ incomplete: undefined });
      folder.mockReturnValueOnce(undefined);
      find.mockResolvedValueOnce([noTags]);
      await expect(readDefectCases(parser)).resolves.toMatchObject({ incomplete: expect.stringContaining("plain.feature") });

      const linked = vscode.Uri.file(path.join(root, "linked.feature"));
      await fs.symlink(noTags.fsPath, linked.fsPath);
      find.mockResolvedValueOnce([linked]);
      await expect(readDefectCases(parser)).resolves.toMatchObject({ incomplete: expect.stringMatching(/linked\.feature.*symbolic link/) });

      const stopped = new AbortController();
      find.mockImplementationOnce(async () => {
        stopped.abort();
        return [noTags];
      });
      await expect(readDefectCases(parser, stopped.signal)).rejects.toMatchObject({ name: "AbortError" });
    } finally {
      for (const spy of [find, folder, parse, read]) {spy.mockRestore();}
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("ignores an earlier account's delayed response and recovers from a rejected configuration request", async () => {
    const shared = storage();
    let send!: (value: Response) => void;
    const earlier = new Promise<Response>((resolve) => {send = resolve;});
    const initial = jira(async () => earlier);
    const newAccount = jira(async () => new Response(null, { status: 400 }), "priya@example.com");
    const cache = new DefectTracking(shared, () => undefined, () => Promise.reject(new Error("Local case index unavailable")));
    cache.connect(initial, scope);
    const refresh = cache.refresh(initial, scope);
    await cache.reset(true);
    cache.connect(newAccount, scope);
    await cache.refresh(newAccount, scope);
    send(Response.json({ isLast: true, issues: [wireIssue()] }));
    await refresh;
    expect(cache.state(scope)).toMatchObject({ health: "unavailable", issues: [] });
    expect(await cache.denied(new Error("Generic network error"))).toBe(false);
    const retry = jira(async () => Response.json({ issues: [wireIssue("SHOP-408")], isLast: true }), "priya@example.com");
    await cache.refresh(retry, scope);
    expect(cache.state(scope)).toMatchObject({ health: "ready", issues: [{ key: "SHOP-408" }] });
    expect(cache.matches({ id: "pay-card", example: "amex" })).toEqual([]);
  });

  it("keeps a confirmed list readable after a cache persistence failure and retries the next save", async () => {
    const state = storage();
    const save = vi.spyOn(state, "update").mockRejectedValueOnce(new Error("Storage locked"));
    const issue = wireIssue();
    const connection = jira(async () => Response.json({ issues: [issue, { ...issue, id: "40000", key: "SHOP-400" }], isLast: true }));
    const cache = new DefectTracking(state, () => undefined, () => Promise.resolve(undefined));
    cache.connect(connection, scope);
    cache.connect(connection, scope);
    await cache.refresh(connection, scope);
    await vi.waitFor(() => expect(save).toHaveBeenCalledOnce());
    expect(cache.state(scope).issues).toHaveLength(2);
    const [first] = cache.state(scope).issues;
    cache.confirm({ ...first!, status: "In Progress" });
    await vi.waitFor(() => expect(save).toHaveBeenCalledTimes(2));
    cache.forget(issue.id);
    expect(cache.state(scope).issues.map(({ key }) => key)).toEqual(["SHOP-400"]);
    await cache.reset(false);
    cache.confirm(first!);
    cache.forget("40000");
    expect(cache.state(scope).issues).toEqual([]);
  });

  it("caps tracking at 200 issues and declines to persist a snapshot above the byte budget", async () => {
    const shared = storage();
    const labels = ["sw-checkout", ...Array.from({ length: 35 }, (_, i) =>
      `sw1.checkout.${"a".repeat(28)}-${i}.${"b".repeat(30)}`)];
    const name = "x".repeat(255);
    let page = 0;
    const connection = jira(async () => {
      const start = page++ * 25;
      const issues = Array.from({ length: 25 }, (_, index) => {
        const id = String(start + index + 10_000);
        return { id, key: `SHOP-${id}`, fields: {
          summary: name, updated: version, labels,
          status: { id: "1", name }, priority: { name }, resolution: { name },
          assignee: { displayName: name }, reporter: { displayName: name },
        } };
      });
      return Response.json({ issues, nextPageToken: String(page) });
    });
    const cache = new DefectTracking(shared, () => undefined, () => Promise.resolve(undefined));
    cache.connect(connection, scope);
    await cache.refresh(connection, scope);
    expect(cache.state(scope).incomplete).toBe(true);
    expect(cache.state(scope).issues).toHaveLength(200);
    expect(cache.state(scope).issues[0]?.cases).toHaveLength(35);
    expect(page).toBe(8);
    const reopened = new DefectTracking(shared, () => undefined, () => Promise.resolve(undefined));
    reopened.connect(connection, scope);
    expect(reopened.state(scope).issues).toHaveLength(0);
  });

  it("reads back a label write that lost its response and does not initiate a second write", async () => {
    const issue = wireIssue();
    let apply = true;
    const writes: unknown[] = [];
    const connection = jira(async (_url, init) => {
      if (init.method !== "PUT") {return Response.json(issue);}
      const { update } = JSON.parse(String(init.body)) as { update: { labels: { add: string }[] } };
      writes.push(update);
      if (apply) {issue.fields.labels.push(...update.labels.map(({ add }) => add));}
      throw new Error("Connection interrupted");
    });
    const identity = { id: "refund" };
    await expect(registerTrackedDefect(connection, scope, issue.id, identity)).resolves.toMatchObject({ key: issue.key });
    await expect(registerTrackedDefect(connection, scope, issue.id, identity)).resolves.toMatchObject({ key: issue.key });
    expect(writes).toHaveLength(1);
    apply = false;
    await expect(registerTrackedDefect(connection, scope, issue.id, { id: "chargeback" }))
      .rejects.toThrow("Jira has not confirmed the tracking labels");
    expect(writes).toHaveLength(2);
  });
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((accept) => {resolve = accept;});
  return { promise, resolve };
}

const verificationIdentity = { engine: "legacy-direct", schemaProfile: "test" } as const;

function verificationGateway(run: ExecutionGateway["run"]): ExecutionGateway {
  return {
    running: false, run, debug: vi.fn(), cancel: vi.fn(), dispose: vi.fn(),
    diagnose: async () => [], discover: async () => ({ cases: [], diagnostics: [] }),
    prepare: async (intent: RunIntent) => ({ intent, identity: verificationIdentity, operationId: "verify-operation" }),
  };
}

it("blocks ambiguous cases and cancels an admitted verification even when a pass arrives late", async () => {
  const config = makeConfig();
  vi.spyOn(config, "defectsSuiteId", "get").mockReturnValue("checkout");
  vi.spyOn(config, "defectsProjects", "get").mockReturnValue(["SHOP"]);
  const issue = wireIssue();
  issue.fields.labels.push("sw1.checkout.pay-card");
  const writes: Array<string | undefined> = [];
  const connection = jira(async (url, init) => {
    const route = new URL(url).pathname;
    if (route.endsWith("/search/jql")) {return Response.json({ issues: [issue], isLast: true });}
    if (init.method === "PUT" || init.method === "POST") {writes.push(init.method);}
    if (route.endsWith("/changelog")) {return Response.json({ values: [] });}
    return Response.json(issue);
  });
  const source = FeatureParser.create(logger).parseFeatureContent([
    "Feature: Checkout", "@SW_CASE_pay-card", "Scenario Outline: Pay with <card>", "  Given I enter <card>",
    "  Examples:", "    | card | sw_example_id |", "    | Visa | visa |", "    | Amex | amex |",
  ].join("\n"), { deferExampleSubstitution: true })!;
  const exact = new DefectCases();
  exact.add("/checkout.feature", source, "version");
  let cases = new DefectCases();
  cases.add("/checkout.feature", source, "version");
  cases.add("/duplicate.feature", source, "duplicate-version");
  const run = deferred<RunCompletion>();
  const execute = vi.fn<ExecutionGateway["run"]>(() => run.promise);
  const messages: DefectsHostMessage[] = [];
  const panel = new DefectsTeamPanel(storage() as Memento, config, { list: () => [] } as unknown as DefectHistory,
    (message) => messages.push(message), async () => cases,
    { gateway: verificationGateway(execute), trust: new WorkspaceTrust(() => true), environment: () => undefined });
  const tracking = () => messages.filter((message) => message.type === "tracking").at(-1)?.tracking;
  const verification = () => messages.filter((message) => message.type === "verification").at(-1)?.verification;
  try {
    panel.bind();
    panel.connect(connection);
    await vi.waitFor(() => expect(tracking()?.health).toBe("ready"));
    const epoch = tracking()!.epoch;
    await panel.receive({ type: "trackingTab", tab: "tracked" }, connection.signal);
    await panel.receive({ type: "trackedIssue", id: issue.id, epoch }, connection.signal);
    await panel.receive({ type: "verifyFix", id: issue.id, epoch }, connection.signal);
    await vi.waitFor(() => expect(verification()).toMatchObject({ state: "unavailable", notice: expect.stringContaining("missing or ambiguous") }));
    expect(execute).not.toHaveBeenCalled();

    cases = exact;
    await panel.receive({ type: "verifyFix", id: issue.id, epoch }, connection.signal);
    await vi.waitFor(() => expect(execute).toHaveBeenCalledOnce());
    const [prepared, options] = execute.mock.calls[0]!;
    const [target] = prepared.intent.targets;
    expect(prepared.intent.targets).toEqual([{ kind: "scenario", sourceVersion: "version",
      scenario: { filePath: "/checkout.feature", line: 7, kind: "outline", name: "Pay with <card>", outlineName: "Pay with <card>" } }]);
    if (target?.kind !== "scenario") {throw new Error("Verification requires a single scenario target.");}
    await panel.receive({ type: "verifyFix", id: issue.id, epoch }, connection.signal);
    await panel.receive({ type: "cancelVerification", id: issue.id, epoch }, connection.signal);
    expect(options?.signal?.aborted).toBe(true);
    run.resolve({
      identity: verificationIdentity, state: "complete", output: "", passed: 1, failed: 0, durationMs: 1, artifactId: "late-run",
      results: [{ scenario: target.scenario, outcome: "passed", attempts: 1, flaky: false, durationMs: 1 }],
    });
    await vi.waitFor(() => expect(verification()).toMatchObject({ state: "cancelled" }));
    expect(execute).toHaveBeenCalledOnce();
    expect(writes).toEqual([]);
  } finally {
    await panel.reset(false);
  }
});

it("checks saved case choice and current issue scope before admitting verification", async () => {
  const config = makeConfig();
  vi.spyOn(config, "defectsSuiteId", "get").mockReturnValue("checkout");
  vi.spyOn(config, "defectsProjects", "get").mockReturnValue(["SHOP"]);
  const first = wireIssue();
  const second = { ...wireIssue("SHOP-306"), id: "30600" };
  let labels = ["sw-checkout", "sw1.checkout.pay-card.visa", "sw1.checkout.pay-card.amex"];
  const connection = jira(async (url) => {
    const route = new URL(url).pathname;
    if (route.endsWith("/search/jql")) {return Response.json({ issues: [first, second], isLast: true });}
    if (route.endsWith("/changelog")) {return Response.json({ values: [] });}
    return Response.json(route.endsWith(first.id) ? { ...first, fields: { ...first.fields, labels } } : second);
  });
  const picker = vi.spyOn(vscode.window, "showQuickPick");
  const execute = vi.fn<ExecutionGateway["run"]>();
  const messages: DefectsHostMessage[] = [];
  const sourceScan = deferred<DefectCases>();
  const read = vi.fn<(signal: AbortSignal) => Promise<DefectCases | undefined>>().mockResolvedValue(undefined);
  const panel = new DefectsTeamPanel(storage() as Memento, config, { list: () => [] } as unknown as DefectHistory,
    (message) => messages.push(message), read,
    { gateway: verificationGateway(execute), trust: new WorkspaceTrust(() => true), environment: () => undefined });
  const tracking = () => messages.filter((message) => message.type === "tracking").at(-1)?.tracking;
  const verification = () => messages.filter((message) => message.type === "verification").at(-1)?.verification;
  try {
    panel.bind();
    panel.connect(connection);
    await vi.waitFor(() => expect(tracking()?.health).toBe("ready"));
    const epoch = tracking()!.epoch;
    await panel.receive({ type: "trackingTab", tab: "tracked" }, connection.signal);
    await panel.receive({ type: "trackedIssue", id: first.id, epoch }, connection.signal);
    await panel.receive({ type: "verifyFix", id: second.id, epoch }, connection.signal);
    await panel.receive({ type: "verifyFix", id: first.id, epoch: epoch + 1 }, connection.signal);
    expect(verification()).toBeUndefined();

    const verify = () => panel.receive({ type: "verifyFix", id: first.id, epoch }, connection.signal);
    picker.mockResolvedValueOnce(undefined);
    await verify();
    await vi.waitFor(() => expect(verification()).toMatchObject({ state: "cancelled" }));
    expect(picker.mock.calls[0]?.[0]).toEqual([
      { label: "pay-card / visa", entry: { id: "pay-card", example: "visa" } },
      { label: "pay-card / amex", entry: { id: "pay-card", example: "amex" } },
    ]);

    labels = ["sw-checkout"];
    await verify();
    await vi.waitFor(() => expect(verification()).toMatchObject({ state: "unavailable", notice: expect.stringContaining("no exact saved case") }));

    labels = first.fields.labels;
    await verify();
    await vi.waitFor(() => expect(verification()).toMatchObject({ state: "unavailable", notice: expect.stringContaining("could not be scanned") }));

    read.mockReturnValueOnce(sourceScan.promise);
    const scans = read.mock.calls.length;
    await verify();
    await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(scans + 1));
    await panel.receive({ type: "trackedIssue", id: second.id, epoch }, connection.signal);
    await panel.receive({ type: "verifyFix", id: second.id, epoch }, connection.signal);
    expect(verification()).toMatchObject({ state: "unavailable", notice: "A verification is already running." });
    sourceScan.resolve(new DefectCases());
    await vi.waitFor(() => expect(verification()).toMatchObject({ state: "cancelled" }));

    await panel.receive({ type: "trackedIssue", id: first.id, epoch }, connection.signal);
    labels = ["sw-other-suite", "sw1.checkout.pay-card.visa"];
    await verify();
    await vi.waitFor(() => expect(tracking()?.issues.map(({ id }) => id)).toEqual([second.id]));
    expect(execute).not.toHaveBeenCalled();
  } finally {
    picker.mockRestore();
    await panel.reset(false);
  }
});

it("requires a unique matching artifact result from the current complete run", async () => {
  const scenario = { filePath: "/checkout.feature", line: 7, name: "Pay with <card>", kind: "outline" } as const;
  const passed = { scenario, outcome: "passed", durationMs: 1, attempts: 1, flaky: false } as const;
  const completion: RunCompletion = {
    identity: verificationIdentity, state: "complete", output: "", passed: 1, failed: 0, durationMs: 1,
    artifactId: "current-run", results: [passed],
  };
  const execute = vi.fn<ExecutionGateway["run"]>()
    .mockResolvedValueOnce({ ...completion, results: [{ ...passed, scenario: { ...scenario, line: 8 } }] })
    .mockResolvedValueOnce({ ...completion, results: [{ ...passed, scenario: { ...scenario, filePath: "/other.feature" } }] })
    .mockResolvedValueOnce({ ...completion, artifactId: undefined })
    .mockResolvedValueOnce({ ...completion, results: [] })
    .mockResolvedValueOnce({ ...completion, results: [passed, passed] })
    .mockResolvedValueOnce({ ...completion, results: [{ ...passed, outcome: "interrupted" }] })
    .mockResolvedValueOnce({ ...completion, state: "cancelled" })
    .mockResolvedValueOnce({ ...completion, state: "partial" })
    .mockRejectedValueOnce(new ExecutionFailure({ ...completion, state: "partial", failure: "Playwright report unavailable" }))
    .mockRejectedValueOnce(new Error("Execution admission rejected"));
  const verify = () => verifyDefectCase(verificationGateway(execute), { scenario, sourceVersion: "version" }, undefined,
    undefined, new AbortController().signal);
  for (const reason of ["other row", "other file", "no artifact", "no result", "duplicate result", "interrupted result"]) {
    await expect(verify(), reason).resolves.toMatchObject({ state: "unavailable", notice: expect.stringContaining("no unique result") });
  }
  await expect(verify()).resolves.toMatchObject({ state: "cancelled" });
  await expect(verify()).resolves.toMatchObject({ state: "unavailable", notice: "Verification did not complete." });
  await expect(verify()).resolves.toMatchObject({ state: "unavailable", notice: expect.stringContaining("Playwright report unavailable") });
  await expect(verify()).rejects.toThrow("Execution admission rejected");
});

const visa = { id: "pay-card", example: "visa" };
const linkedFailure: CapturedFailure = {
  id: "linked-failure", name: "Pay with Visa", attempt: 2, outcome: "failed", error: "Gateway timeout",
  failedStep: "Then a receipt is displayed", source: "checkout.feature", steps: [], evidence: [],
  project: "Chromium", environment: "Staging", teamCase: { suite: "checkout", identity: visa },
  report: { kind: "linked", id: "30500", key: "SHOP-305", site: "checkout.atlassian.net" },
};

it("finds the original Jira-linked failure for the same site, issue, case and example", () => {
  const issue: TrackedDefect = {
    id: "30500", key: "SHOP-305", project: "SHOP", title: "Checkout", cases: [visa], done: true,
    priority: "", assignee: "", reporter: "", resolution: "Fixed", updated: "", status: "Done",
  };
  const { report } = linkedFailure;
  const unrelated: CapturedFailure[] = [
    { ...linkedFailure, report: undefined },
    { ...linkedFailure, report: { ...report!, kind: "creating" } },
    { ...linkedFailure, report: { ...report!, site: "other.atlassian.net" } },
    { ...linkedFailure, report: { ...report!, id: "30600" } },
    { ...linkedFailure, report: { ...report!, id: undefined, key: "SHOP-306" } },
    { ...linkedFailure, teamCase: undefined },
    { ...linkedFailure, teamCase: { suite: "refund", identity: visa } },
    { ...linkedFailure, teamCase: { suite: "checkout", identity: { id: "refund", example: "visa" } } },
    { ...linkedFailure, teamCase: { suite: "checkout", identity: { id: "pay-card", example: "amex" } } },
  ];
  const run = (id: string, failures: readonly CapturedFailure[]): DefectRun => ({
    id, name: "Checkout", createdAt: Date.now(), count: failures.length, omitted: 0, status: "failed", pinned: false, failures,
  });
  const original = (runs: DefectRun[]) => originalFailure(runs, "checkout.atlassian.net", issue, "checkout", visa);
  const unrelatedRun = run("other", unrelated);
  expect(original([unrelatedRun])).toBeUndefined();
  const earliest = { ...linkedFailure, id: "first-linked", report: { ...report!, id: undefined } };
  const recent = [unrelatedRun, run("latest", [linkedFailure]), run("earlier", [earliest])];
  expect(original(recent)).toBe(earliest);
  const created = { ...linkedFailure, report: { ...report!, kind: "created" as const, key: "OLD-305" } };
  expect(original([...recent, run("created", [created])])).toBe(created);
});

it("compares a distinct completed run with available and removed original evidence", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "specwright-verify-comparison-"));
  try {
    const filePath = path.join(root, "checkout.feature");
    const errorLog = path.join(root, "gateway.log");
    const removedLog = path.join(root, "trace.txt");
    await Promise.all([fs.writeFile(filePath, "Feature: Checkout"), fs.writeFile(errorLog, "Timeout"),
      fs.writeFile(removedLog, "Original trace")]);
    const [errorRef, traceRef, sourceVersion] = await Promise.all([
      captureDefectFile(errorLog, root), captureDefectFile(removedLog, root), readFileVersion(filePath),
    ]);
    const scenario = { filePath, line: 7, name: "Pay with Visa", kind: "outline" } as const;
    const original = { ...linkedFailure, evidence: [errorRef!, traceRef!] };
    const passed = { scenario, outcome: "passed", attempts: 1, flaky: false, durationMs: 1 } as const;
    const completion: RunCompletion = {
      identity: verificationIdentity, state: "complete", output: "", passed: 1, failed: 0, durationMs: 1,
      artifactId: "passed", results: [{ ...passed, environment: "QA", project: "Firefox" }],
    };
    await fs.unlink(removedLog);
    const execute = vi.fn<ExecutionGateway["run"]>().mockResolvedValueOnce(completion)
      .mockResolvedValueOnce({ ...completion, artifactId: "mixed", passed: 0, failed: 1, results: [{
        ...passed, outcome: "failed", mixedEnvironments: true, multipleProjects: true, errorStack: "Receipt failed",
        steps: [{ title: "When I pay", status: "passed" }, { title: "Then receipt appears", status: "failed" }],
      }] }).mockResolvedValue({ ...completion, results: [passed] });
    const verify = (baseline?: CapturedFailure) => verifyDefectCase(verificationGateway(execute),
      { scenario, sourceVersion: sourceVersion! }, baseline, "Workspace fallback", new AbortController().signal);
    await expect(verify(original)).resolves.toMatchObject({
      state: "complete", runId: "passed", caseName: "Pay with Visa",
      original: { error: "Gateway timeout", failedStep: "Then a receipt is displayed", project: "Chromium", environment: "Staging",
        evidence: [{ name: "gateway.log", unavailable: false }, { name: "trace.txt", unavailable: true }] },
      result: { outcome: "passed", environment: "QA", project: "Firefox" },
    });
    await expect(verify()).resolves.toMatchObject({
      state: "complete", runId: "mixed", original: undefined, result: { outcome: "failed", environment: undefined,
        multipleProjects: true, mixedEnvironments: true, error: "Receipt failed", failedStep: "Then receipt appears" },
    });
    await expect(verify()).resolves.toMatchObject({ state: "complete", result: { environment: "Workspace fallback" } });
    await fs.appendFile(filePath, "\n# edited");
    await expect(verify()).resolves.toMatchObject({ state: "unavailable", notice: expect.stringContaining("feature changed") });
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

it("navigates only recorded feature sources and leaves a missing source as a readable draft", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "specwright-defect-navigation-"));
  const failure = {
    id: "failure", name: "Pay by card", source: "checkout.feature", sourceRoot: root,
  } as CapturedFailure;
  const run: DefectRun = {
    id: "run", name: "Checkout", createdAt: Date.now(), count: 1, omitted: 0, pinned: false, status: "failed", failures: [failure],
  };
  const location = vscode.Uri.file(path.join(root, failure.source));
  const source = vi.spyOn(vscode.workspace, "openTextDocument").mockResolvedValue({ lineCount: 1 } as vscode.TextDocument);
  const reveal = vi.spyOn(vscode.window, "showTextDocument");
  try {
    expect(locateDefectFailure([run], "no test item")).toBe("No source location is available for this test.");
    expect(locateDefectFailure([run], { uri: vscode.Uri.file(path.join(root, "checkout.test.ts")) }))
      .toBe("No source location is available for this test.");
    expect(locateDefectFailure([run], { uri: location, range: new vscode.Range(0, 0, 1, 0) }))
      .toBe("No recorded failures for this test.");
    expect(locateDefectFailure([run], { uri: location, canResolveChildren: true }))
      .toEqual({ runId: "run", failureId: "failure" });
    expect(locateDefectFailure([run], { runId: "run", failureId: "failure" }))
      .toEqual({ runId: "run", failureId: "failure" });
    await openDefectSource(failure, new WorkspaceTrust(() => true));
    expect(source).not.toHaveBeenCalled();
    await fs.writeFile(location.fsPath, "Feature: Checkout");
    await openDefectSource(failure, new WorkspaceTrust(() => true));
    expect(reveal).toHaveBeenCalledWith(expect.objectContaining({ lineCount: 1 }),
      expect.objectContaining({ selection: new vscode.Range(0, 0, 0, 0) }));
  } finally {
    source.mockRestore();
    reveal.mockRestore();
    await fs.rm(root, { recursive: true, force: true });
  }
});

describe("refresh lifecycle", () => {
  it("keeps previously confirmed rows after an incomplete workspace search", async () => {
    const issue = wireIssue();
    const another = { ...wireIssue("SHOP-306"), id: "30600" };
    const moved = wireIssue("PAY-305");
    const transport = vi.fn<FetchLike>().mockResolvedValueOnce(Response.json({ issues: [issue, another], isLast: true }))
      .mockResolvedValueOnce(Response.json({ issues: [moved] }))
      .mockResolvedValueOnce(new Response(null, { status: 403 }));
    const connection = jira(transport);
    const shared = storage();
    const tracking = new DefectTracking(shared, () => undefined, () => Promise.resolve(undefined));
    tracking.connect(connection, scope);
    await tracking.refresh(connection, scope);
    await tracking.refresh(connection, scope);
    await tracking.settled();
    expect(tracking.state(scope)).toMatchObject({ incomplete: true, issues: [{ key: "PAY-305" }, { key: "SHOP-306" }] });
    const reopened = new DefectTracking(shared, () => undefined, () => Promise.resolve(undefined));
    reopened.connect(connection, scope);
    expect(reopened.state(scope).issues.map(({ key }) => key)).toEqual(["PAY-305", "SHOP-306"]);
    await tracking.refresh(connection, scope);
    expect(tracking.state(scope).issues).toEqual([]);
  });

  it("keeps only the saved row with a valid ID when an incomplete search confirms neither row for its key", async () => {
    const cache = "specwright.defects.tracking.v1";
    const saved = wireIssue();
    const legacy = { ...wireIssue("SHOP-306"), id: "30600" };
    const found = { ...wireIssue("PAY-307"), id: "30700" };
    const connection = jira(vi.fn<FetchLike>()
      .mockResolvedValueOnce(Response.json({ issues: [saved, legacy], isLast: true }))
      .mockResolvedValueOnce(Response.json({ issues: [found] })));
    const shared = storage();
    const first = new DefectTracking(shared, () => undefined, () => Promise.resolve(undefined));
    first.connect(connection, scope);
    await first.refresh(connection, scope);
    await first.settled();
    const stored = shared.get<{ key: string; snapshot: { issues: TrackedDefect[] } }>(cache)!;
    const [valid, other] = stored.snapshot.issues as [TrackedDefect, TrackedDefect];
    stored.snapshot.issues = [{ ...valid, id: "000722" }, valid, { ...other, id: "000723" }];
    await shared.update(cache, stored);

    const reopened = new DefectTracking(shared, () => undefined, () => Promise.resolve(undefined));
    reopened.connect(connection, scope);
    expect(reopened.state(scope).issues).toHaveLength(3);
    await reopened.refresh(connection, scope);
    expect(reopened.state(scope).incomplete).toBe(true);
    expect(reopened.state(scope).issues.map(({ id, key }) => ({ id, key }))).toEqual([
      { id: "30700", key: "PAY-307" }, { id: "30500", key: "SHOP-305" }, { id: "000723", key: "SHOP-306" },
    ]);
  });

  it("merges the selected case's own results even if Jira search did not return them in the suite list", async () => {
    const fixture = wireIssue();
    const another = { ...fixture, id: "30600", key: "SHOP-306" };
    const config = makeConfig();
    vi.spyOn(config, "defectsSuiteId", "get").mockReturnValue("checkout");
    vi.spyOn(config, "defectsProjects", "get").mockReturnValue(["SHOP"]);
    const shared = storage();
    const messages: DefectsHostMessage[] = [];
    const panel = new DefectsTeamPanel(shared as Memento, config, { list: () => [] } as unknown as DefectHistory,
      (message) => messages.push(message), () => Promise.resolve(undefined));
    const selected = () => messages.filter((message) => message.type === "associated").at(-1);
    let query = 0;
    const connection = jira(async (_url, init) => {
      if (!String(init.body).includes("sw1.checkout.pay-card.visa")) {return Response.json({ issues: [], isLast: true });}
      query += 1;
      if (query === 1) {return Response.json({ issues: [fixture, another], isLast: true });}
      if (query === 4) {return new Response(null, { status: 400 });}
      return Response.json({ issues: [fixture] });
    });
    const target = { runId: "run", failureId: "failure" };
    const failure = { teamCase: { suite: "checkout", identity: { id: "pay-card", example: "visa" } } } as CapturedFailure;
    panel.bind();
    panel.connect(connection);
    await vi.waitFor(() => expect(messages.some((message) => message.type === "tracking" && message.tracking?.health === "ready")).toBe(true));
    panel.select(target, failure);
    await vi.waitFor(() => expect(selected()?.issues.map(({ key }) => key)).toEqual(["SHOP-305", "SHOP-306"]));
    panel.select(target, failure);
    await vi.waitFor(() => expect(selected()?.notice).toContain("incomplete list"));
    expect(selected()?.issues.map(({ key }) => key)).toEqual(["SHOP-305", "SHOP-306"]);
    await expect(panel.beforeCreate(target, failure)).resolves.toBe(true);
    await expect(panel.beforeCreate(target, failure)).resolves.toBe(true);
    expect(selected()?.notice).toContain("check is unavailable");
    expect(selected()?.issues.map(({ key }) => key)).toEqual(["SHOP-305", "SHOP-306"]);
    await panel.reset(false);
  });

  it("starts one inventory scan until it settles and discards its result after a scope change", async () => {
    const held = deferred<DefectCases | undefined>();
    const index = vi.fn<(signal: AbortSignal) => Promise<DefectCases | undefined>>()
      .mockReturnValueOnce(held.promise).mockResolvedValue(undefined);
    const connection = jira(async () => Response.json({ issues: [wireIssue()], isLast: true }));
    const tracking = new DefectTracking(storage(), () => undefined, index);
    tracking.connect(connection, scope);
    await tracking.refresh(connection, scope);
    await tracking.refresh(connection, scope);
    expect(index).toHaveBeenCalledOnce();

    await tracking.reset(true);
    expect(index.mock.calls[0]?.[0].aborted).toBe(true);
    const newScope = trackingScope("checkout", ["SHOP"])!;
    tracking.connect(connection, newScope);
    await tracking.refresh(connection, newScope);
    expect(index).toHaveBeenCalledTimes(2);
    const old = new DefectCases();
    old.add("/older.feature", FeatureParser.create(logger).parseFeatureContent([
      "Feature: Old workspace", "@SW_CASE_pay-card", "Scenario Outline: Old card payment",
      "Given <card>", "Examples:", "| card | sw_example_id |", "| Visa | visa |",
    ].join("\n"), { deferExampleSubstitution: true })!);
    held.resolve(old);
    await held.promise;
    expect(tracking.state(newScope).caseNames).toBeUndefined();
  });

  it("waits for buffered saves and the subsequent purge, and reports a refused cache deletion", async () => {
    const shared = storage();
    const saved = shared.update.bind(shared);
    const writing = deferred<void>();
    const allowWrite = deferred<void>();
    const deleting = deferred<void>();
    const allowDelete = deferred<void>();
    const update = vi.spyOn(shared, "update")
      .mockImplementationOnce(async (key, value) => {
        writing.resolve();
        await allowWrite.promise;
        await saved(key, value);
      })
      .mockImplementationOnce(async (key, value) => {
        deleting.resolve();
        await allowDelete.promise;
        await saved(key, value);
      });
    const connection = jira(async () => Response.json({ issues: [wireIssue()], isLast: true }));
    const tracking = new DefectTracking(shared, () => undefined, () => Promise.resolve(undefined));
    tracking.connect(connection, scope);
    await tracking.refresh(connection, scope);
    await writing.promise;
    let cleared = false;
    const purging = tracking.reset(true).then(() => {cleared = true;});
    expect(tracking.state(scope).issues).toEqual([]);
    expect(update).toHaveBeenCalledOnce();
    expect(cleared).toBe(false);
    allowWrite.resolve();
    await deleting.promise;
    expect(cleared).toBe(false);
    expect(update.mock.calls[1]?.[1]).toBeUndefined();
    allowDelete.resolve();
    await purging;
    await tracking.settled();
    expect(cleared).toBe(true);
    expect(shared.get("specwright.defects.tracking.v1")).toBeUndefined();

    tracking.connect(connection, scope);
    await tracking.refresh(connection, scope);
    await tracking.settled();
    update.mockRejectedValueOnce(new Error("Storage unavailable"));
    const denied = jira(async () => new Response(null, { status: 403 }));
    await expect(tracking.refresh(denied, scope)).rejects.toThrow("Could not clear the saved Jira tracking cache");
    expect(tracking.state(scope)).toMatchObject({ health: "denied", issues: [] });
  });

  it("treats malformed optional activity and workflow responses as unavailable", async () => {
    const issue = wireIssue();
    const connection = jira(async (url) => {
      const route = new URL(url).pathname;
      return Response.json(route.endsWith(issue.id) ? issue : { unexpected: [] });
    });
    await expect(trackedDefectDetail(connection, scope, issue.id))
      .resolves.toMatchObject({ issue: { key: "SHOP-305" }, notice: expect.stringContaining("change history could not be loaded") });
    await expect(reviewDefectTransitions(connection, scope, issue.id)).rejects.toThrow("Jira returned an invalid transition list");
  });
});

it("coalesces pending detail requests and aborts the old detail when navigating to a different issue", async () => {
  const config = makeConfig();
  vi.spyOn(config, "defectsSuiteId", "get").mockReturnValue("checkout");
  vi.spyOn(config, "defectsProjects", "get").mockReturnValue(["SHOP"]);
  const first = wireIssue();
  const second = { ...wireIssue("SHOP-306"), id: "30600" };
  let pending = deferred<Response>();
  const detailFetches: RequestInit[] = [];
  const connection = jira(async (url, init) => {
    const route = new URL(url).pathname;
    if (route.endsWith("/search/jql")) {return Response.json({ issues: [first, second], isLast: true });}
    if (route.endsWith("/changelog")) {return Response.json({ values: [] });}
    detailFetches.push(init);
    return route.endsWith(first.id) ? pending.promise : Response.json(second);
  });
  const messages: DefectsHostMessage[] = [];
  const panel = new DefectsTeamPanel(storage() as Memento, config, { list: () => [] } as unknown as DefectHistory,
    (message) => messages.push(message), () => Promise.resolve(undefined));
  panel.bind();
  panel.connect(connection);
  const snapshot = () => messages.filter((message) => message.type === "tracking").at(-1)?.tracking;
  await vi.waitFor(() => expect(snapshot()?.health).toBe("ready"));
  const epoch = snapshot()!.epoch;
  await panel.receive({ type: "trackedIssue", id: first.id, epoch }, connection.signal);
  await panel.receive({ type: "trackedIssue", id: first.id, epoch }, connection.signal);
  expect(detailFetches).toHaveLength(1);
  await panel.receive({ type: "trackedIssue", id: second.id, epoch }, connection.signal);
  expect(detailFetches[0]?.signal?.aborted).toBe(true);
  pending.resolve(Response.json({ ...first, fields: { ...first.fields, summary: "Stale issue detail" } }));
  await vi.waitFor(() => expect(messages.filter((message) => message.type === "trackedDetail").at(-1)).toMatchObject({
    issue: { key: "SHOP-306" }, activity: [],
  }));
  expect(messages.some((message) => message.type === "trackedDetail" && message.issue?.title === "Stale issue detail")).toBe(false);
  pending = deferred<Response>();
  await panel.receive({ type: "trackedIssue", id: first.id, epoch }, connection.signal);
  await panel.receive({ type: "trackingTab", tab: "failed" }, connection.signal);
  expect(detailFetches.at(-1)?.signal?.aborted).toBe(true);
  const interrupted = pending;
  const fetched = detailFetches.length;
  pending = deferred<Response>();
  await panel.receive({ type: "trackingTab", tab: "tracked" }, connection.signal);
  expect(detailFetches).toHaveLength(fetched + 1);
  interrupted.resolve(Response.json(first));
  pending.resolve(Response.json({ ...first, fields: { ...first.fields, summary: "Updated while reviewing a failure" } }));
  await vi.waitFor(() => expect(messages.filter((message) => message.type === "trackedDetail").at(-1)).toMatchObject({
    issue: { key: "SHOP-305", title: "Updated while reviewing a failure" }, activity: [],
  }));
  await panel.reset(false);
});

it("retains a bounded number of case lookups beyond the suite list", async () => {
  const config = makeConfig();
  vi.spyOn(config, "defectsSuiteId", "get").mockReturnValue("checkout");
  vi.spyOn(config, "defectsProjects", "get").mockReturnValue(["SHOP"]);
  const messages: DefectsHostMessage[] = [];
  const history = { list: () => [] } as unknown as DefectHistory;
  const team = new DefectsTeamPanel(storage() as Memento, config, history,
    (message) => messages.push(message), () => Promise.resolve(undefined));
  const connection = jira(async (_url, init) => {
    const index = /sw1\.checkout\.example-(\d+)/.exec(String(init.body))?.[1];
    if (!index) {return Response.json({ isLast: true, issues: [] });}
    const issue = wireIssue(`SHOP-30${index}`);
    issue.fields.labels = ["sw-checkout", `sw1.checkout.example-${index}`];
    return Response.json({ isLast: true, issues: [issue] });
  });
  team.bind();
  team.connect(connection);
  await vi.waitFor(() => expect(messages.some((message) => message.type === "tracking" && message.tracking?.health === "ready")).toBe(true));
  const recent = () => messages.filter((message) => message.type === "associated").at(-1);
  const select = (index: number) => team.select({ runId: "run", failureId: `failure-${index}` }, {
    teamCase: { suite: "checkout", identity: { id: `example-${index}` } },
  } as CapturedFailure);
  for (let index = 1; index <= 9; index += 1) {
    select(index);
    await vi.waitFor(() => expect(recent()?.issues[0]?.key).toBe(`SHOP-30${index}`));
  }
  select(2);
  expect(recent()).toMatchObject({ notice: "Checking Jira for associated defects…", issues: [{ key: "SHOP-302" }] });
  select(1);
  expect(recent()).toMatchObject({ notice: "Checking Jira for associated defects…", issues: [] });
  await team.reset(false);
});

it("reports a denied cache deletion through the editor and keeps the old rows hidden", async () => {
  const state = storage();
  const config = makeConfig();
  vi.spyOn(config, "defectsSuiteId", "get").mockReturnValue("checkout");
  vi.spyOn(config, "defectsProjects", "get").mockReturnValue(["SHOP"]);
  const messages: DefectsHostMessage[] = [];
  const team = new DefectsTeamPanel(state as Memento, config, { list: () => [] } as unknown as DefectHistory,
    (message) => messages.push(message), () => Promise.resolve(undefined));
  let deny = false;
  const connection = jira(async () => deny ? new Response(null, { status: 403 })
    : Response.json({ isLast: true, issues: [wireIssue()] }));
  team.bind();
  team.connect(connection);
  const tracking = () => messages.filter((message) => message.type === "tracking").at(-1)?.tracking;
  await vi.waitFor(() => expect(tracking()?.health).toBe("ready"));
  await team.settled();
  const write = vi.spyOn(state, "update").mockRejectedValueOnce(new Error("A disk write was refused"));
  deny = true;
  await team.receive({ type: "trackingRefresh" }, connection.signal);
  await vi.waitFor(() => expect(messages).toContainEqual({
    type: "status", text: "Could not clear the saved Jira tracking cache.", busy: false,
  }));
  expect(tracking()).toMatchObject({ health: "denied", issues: [] });
  write.mockRestore();
  await team.reset(true);
});

it("reconciles case matches with partial and complete suite refreshes and keeps the newest Jira status", async () => {
  const config = makeConfig();
  vi.spyOn(config, "defectsSuiteId", "get").mockReturnValue("checkout");
  vi.spyOn(config, "defectsProjects", "get").mockReturnValue(["SHOP"]);
  const first = wireIssue();
  const second = { ...wireIssue("SHOP-306"), id: "30600" };
  const current = wireIssue();
  let suite: { issues: unknown[]; isLast: boolean } = { issues: [], isLast: true };
  let casePage: { issues: unknown[]; isLast: boolean } = { issues: [first, second], isLast: true };
  const connection = jira(async (_url, init) => Response.json(String(init.body).includes("sw1.checkout.pay-card.visa") ? casePage : suite));
  const messages: DefectsHostMessage[] = [];
  const team = new DefectsTeamPanel(storage() as Memento, config, { list: () => [] } as unknown as DefectHistory,
    (message) => messages.push(message), () => Promise.resolve(undefined));
  const display = () => messages.filter((message) => message.type === "associated").at(-1);
  const fail = { teamCase: { suite: "checkout", identity: { id: "pay-card", example: "visa" } } } as CapturedFailure;
  team.bind();
  team.connect(connection);
  await vi.waitFor(() => expect(messages.some((message) => message.type === "tracking" && message.tracking?.health === "ready")).toBe(true));
  team.select({ runId: "run", failureId: "failure" }, fail);
  await vi.waitFor(() => expect(display()?.issues).toHaveLength(2));
  expect(display()?.issues[0]?.status).toBe("Open");

  current.fields.status.name = "In Progress";
  current.fields.updated = "2026-10-25T00:00:00Z";
  suite = { issues: [current], isLast: false };
  await team.receive({ type: "trackingRefresh" }, connection.signal);
  await vi.waitFor(() => expect(display()).toMatchObject({
    notice: expect.stringContaining("incomplete list"),
    issues: [{ key: "SHOP-305", status: "In Progress" }, { key: "SHOP-306", status: "Open" }],
  }));

  casePage = { issues: [first], isLast: false };
  const beforeTab = messages.length;
  await team.receive({ type: "trackingTab", tab: "tracked" }, connection.signal);
  await team.receive({ type: "trackingTab", tab: "failed" }, connection.signal);
  await vi.waitFor(() => expect(messages.length).toBeGreaterThan(beforeTab + 1));
  expect(display()?.issues).toMatchObject([{ key: "SHOP-305", status: "In Progress" }, { key: "SHOP-306" }]);

  current.fields.status.name = "Resolved";
  current.fields.updated = "2026-10-26T00:00:00Z";
  suite = { issues: [current], isLast: true };
  await team.receive({ type: "trackingRefresh" }, connection.signal);
  await vi.waitFor(() => expect(display()?.issues).toMatchObject([{ key: "SHOP-305", status: "Resolved" }]));

  suite = { issues: [], isLast: true };
  await team.receive({ type: "trackingRefresh" }, connection.signal);
  await vi.waitFor(() => expect(display()?.issues).toEqual([]));
  await team.reset(false);
});

it("names the file that blocks verification of a tracked defect", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "specwright-blocked-verification-"));
  const large = path.join(root, "large.feature");
  await fs.writeFile(large, " ".repeat(300 * 1024));
  const find = vi.spyOn(vscode.workspace, "findFiles").mockResolvedValue([vscode.Uri.file(large)]);
  const folder = vi.spyOn(vscode.workspace, "getWorkspaceFolder").mockReturnValue({ name: "checkout", index: 0, uri: vscode.Uri.file(root) });
  const config = makeConfig();
  vi.spyOn(config, "defectsSuiteId", "get").mockReturnValue("checkout");
  vi.spyOn(config, "defectsProjects", "get").mockReturnValue(["SHOP"]);
  const issue = wireIssue();
  const connection = jira(async (url) => {
    const route = new URL(url).pathname;
    return Response.json(route.endsWith("/search/jql") ? { issues: [issue], isLast: true }
      : route.endsWith("/changelog") ? { values: [] } : issue);
  });
  const execute = vi.fn<ExecutionGateway["run"]>();
  const messages: DefectsHostMessage[] = [];
  const parser = FeatureParser.create(logger);
  const panel = new DefectsTeamPanel(storage() as Memento, config, { list: () => [] } as unknown as DefectHistory,
    (message) => messages.push(message), (signal) => readDefectCases(parser, signal),
    { gateway: verificationGateway(execute), trust: new WorkspaceTrust(() => true), environment: () => undefined });
  const tracking = () => messages.filter((message) => message.type === "tracking").at(-1)?.tracking;
  try {
    panel.bind();
    panel.connect(connection);
    await vi.waitFor(() => expect(tracking()?.health).toBe("ready"));
    const epoch = tracking()!.epoch;
    await panel.receive({ type: "trackingTab", tab: "tracked" }, connection.signal);
    await panel.receive({ type: "trackedIssue", id: issue.id, epoch }, connection.signal);
    await panel.receive({ type: "verifyFix", id: issue.id, epoch }, connection.signal);
    await vi.waitFor(() => expect(messages.filter((message) => message.type === "verification").at(-1)?.verification).toMatchObject({
      state: "unavailable", notice: expect.stringMatching(/could not be scanned for exact cases because .*large\.feature exceeds 256 KiB\./),
    }));
    expect(execute).not.toHaveBeenCalled();
  } finally {
    await panel.reset(false);
    find.mockRestore();
    folder.mockRestore();
    await fs.rm(root, { recursive: true, force: true });
  }
});
