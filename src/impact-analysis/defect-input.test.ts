import { expect, it } from "vitest";
import { registerTrackedDefect } from "../defects/jira-defect-tracking";
import { Logger } from "../utils/logger";
import { reviewHistory } from "./defect-history";
import { historyTarget, readHistory } from "./defect-input";
import history from "./example/history.json";

const row = history.reports[0]!;
const run = row.runs![0]!;
const read = (patch: object) => readHistory({ ...history, reports: [{ ...row, ...patch }] });

it("keeps selected reproduction details and strips private payloads at every level", () => {
  const privateData = { drafts: ["private"], rawLog: "private", attachments: ["private"], error: "private", reporter: "private" };
  const result = readHistory({ ...history, ...privateData, reports: [
    { ...row, ...privateData, runs: [{ ...run, ...privateData, identity: { ...run.identity, ...privateData },
      mixedEnvironments: true, multipleProjects: false }] },
  ] });
  expect(JSON.stringify(result)).not.toContain("private");
  expect(result.reports[0]).toMatchObject({
    trigger: row.trigger, expected: row.expected, actual: row.actual, versions: row.versions,
    resolution: row.resolution, fixes: row.fixes, criteria: row.criteria, cases: [run.identity],
    runs: [{ ...run, mixedEnvironments: true, multipleProjects: false }],
  });
  expect(historyTarget("retry")).toEqual({ id: "retry" });
  expect(readHistory(history).reports[2]?.duplicateOf).toBe(row.id);
});

it("rejects incomplete, inconsistent, or out-of-scope defect sources", () => {
  for (const patch of [{ version: 2 }, { complete: false }, { suite: 42 }, { suite: "bad.suite" },
    { capturedAt: 42 }, { capturedAt: "bad" }, { reports: {} }, { reports: [null] },
    { reports: [row, { ...row, id: "123" }] }, { reports: [row, { ...row, key: "SHOP-1" }] },
    { reports: [row, { ...row, classification: "flaky" }] }]) {
    expect(() => reviewHistory(readHistory({ ...history, ...patch }))).toThrow();
  }
  expect(() => readHistory(null)).toThrow();
  for (const patch of [{ site: "other.atlassian.net" }, { suite: "billing" }, { project: "OTHER" },
    { private: true }, { draft: true }, { restricted: true }, { title: " " }, { title: 1 }, { title: "a".repeat(256) }, { classification: "unknown" },
    { versions: 42 }, { fixes: Array(101) }, { reopened: ["bad"] }, { reopened: [1] },
    { reopened: ["2027-12-01T00:00:00.000Z"] }, { criteria: ["@AC_ELSE-1_1"] }, { criteria: ["none"] },
    { criteria: ["@AC_B@D-1_1"] }, { caseLabels: ["sw1.other.retry.visa"] }, { duplicateOf: "SHOP-1" }]) {
    expect(() => read(patch)).toThrow();
  }
});

it("accepts run evidence only for the exact linked case and example", () => {
  for (const identity of [null, {}, { id: "a.a" }, { id: "retry" }, { id: "retry", example: "amex" },
    { id: "retry", example: 42 }, { id: "retry", example: "bad.id" }]) {
    expect(() => read({ runs: [{ ...run, identity }] })).toThrow();
  }
  for (const runs of [[null], [{ ...run, attempt: 0 }], [{ ...run, attempt: "1" }], [{ ...run, attempt: 1.5 }], [{ ...run, flaky: 1 }], [{ ...run, kind: "retest" }], [{ ...run, outcome: "ok" }]]) {
    expect(() => read({ runs })).toThrow();
  }
});

it("preserves the exact example when tracking emits both case and example labels", async () => {
  const labels: string[] = [];
  const issue = { id: row.id, key: row.key, fields: { labels, summary: row.title } };
  await registerTrackedDefect({
    site: history.site, credentials: { email: "test@example.invalid", token: "dummy-value" },
    signal: new AbortController().signal, logger: Logger.create(),
    fetchImpl: async (_url, init) => {
      if (init.method === "PUT") {
        const body = JSON.parse(String(init.body));
        for (const { add } of body.update.labels) {labels.push(add);}
        return new Response(null, { status: 204 });
      }
      return Response.json(issue);
    },
  }, { suite: history.suite, projects: [history.project] }, row.key, run.identity);
  const caseLabels = labels.filter(label => label.startsWith("sw1."));
  expect(caseLabels).toEqual(["sw1.checkout.retry", "sw1.checkout.retry.visa"]);
  const input = read({ caseLabels });
  expect(reviewHistory(input, run.identity).confirmed[0]?.key).toBe(row.key);
  expect(reviewHistory(input, { id: "retry" }).confirmed).toEqual([]);
  expect(() => read({ caseLabels, runs: [{ ...run, identity: { id: "retry" } }] })).toThrow(/linked case/);
});

it("honors access markers throughout the export and keeps the test project distinct from Jira", () => {
  for (const restriction of [{ private: true }, { restricted: true }, { draft: true }]) {
    expect(() => readHistory({ ...history, ...restriction })).toThrow(/private/);
  }
  for (const patch of [{ restricted: true }, { site: "other.atlassian.net" }, { suite: "other" },
    { identity: { ...run.identity, private: true } }, { identity: { ...run.identity, suite: "other" } }]) {
    expect(() => read({ runs: [{ ...run, failedStep: "confidential", ...patch }] })).toThrow(/private|scope/);
  }
  expect(read({ runs: [{ ...run, private: false }] }).reports[0]?.runs[0]?.project).toBe("chromium");
});

it("keeps different attempts, projects and examples from one execution and removes exact repeats", () => {
  const retry = { ...run, attempt: 2 };
  const otherProject = { ...run, project: "firefox" };
  const otherExample = { ...run, identity: { id: "retry", example: "amex" } };
  const data = read({ caseLabels: [...row.caseLabels!, "sw1.checkout.retry.amex"], runs: [run, retry, otherProject, otherExample, run] });
  expect(data.reports[0]?.runs).toEqual([run, retry, otherProject, otherExample]);
  expect(reviewHistory(data, run.identity).counts.confirmed).toBe(1);
});
