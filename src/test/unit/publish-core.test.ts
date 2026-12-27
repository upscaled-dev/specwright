import { describe, it, expect } from "vitest";
import {
  defaultPublishSummary,
  derivePublishProject,
  executionLabel,
  hasExecutionRef,
  isPublishable,
  publishableResults,
  publishDialogSubtitle,
  publishOutcomeLead,
  publishRunLabel,
  summarizePublishable,
  UNKNOWN_EXECUTION,
  type PublishableResult,
  type PublishableSummary,
} from "../../traceability/publish-core";
import { projectFromKey, XrayAdapter } from "../../xray/xray-adapter";
import { ArtifactBuilder, buildArtifactResults } from "../../traceability/run-artifact-store";
import { ExtensionConfig } from "../../core/extension-config";
import { FeatureParser, isOutlineExampleRow } from "../../parsers/feature-parser";
import { resolveBatchSelection } from "../../traceability/batch-selection";
import { runPreflightFlow } from "../../traceability/preflight-flow";
import { artifactKeyResolver, buildTraceabilitySnapshot } from "../../traceability/traceability-model";
import { sameScenario } from "../../traceability/scenario-ref";
import type {
  BatchSelection,
  PreflightDecision,
  PublishOutcome,
  RunArtifact,
  RunArtifactResult,
} from "../../traceability/contracts";
import type { ScenarioRef } from "../../traceability/scenario-ref";
import type { ScenarioResult } from "../../utils/playwright-json-parser";

function ref(filePath: string, line: number, name: string, kind: ScenarioRef["kind"] = "scenario"): ScenarioRef {
  return { filePath, line, name, kind };
}

function makeResult(scenario: ScenarioRef, over: Partial<RunArtifactResult> = {}): RunArtifactResult {
  return { outcome: "passed", durationMs: 1000, attempts: 1, flaky: false, evidenceRefs: [], ...over, scenario };
}

const SELECTION: BatchSelection = { kind: "all-mapped" };

function artifact(results: RunArtifactResult[], preflight: PreflightDecision[] = []): RunArtifact {
  return { id: "run-1", createdAt: 0, results, shards: [], selection: SELECTION, preflight, state: "complete" };
}

describe("publishableResults", () => {
  it("keeps mapped, non-excluded results with a narrowed string testKey", () => {
    const result = publishableResults(
      artifact([
        makeResult(ref("features/calc.feature", 3, "Add"), { testKey: "CALC-1" }),
        makeResult(ref("features/calc.feature", 8, "Sub"), { testKey: "CALC-2" }),
      ])
    );
    expect(result.publishable.map((r) => r.testKey)).toEqual(["CALC-1", "CALC-2"]);
    expect(result.excludedCount).toBe(0);
    expect(result.unmappedCount).toBe(0);
  });

  it("drops a result whose scenario carries an exclude decision (the reconciliation contract)", () => {
    const kept = ref("features/calc.feature", 3, "Add");
    const excluded = ref("features/calc.feature", 8, "Sub");
    const result = publishableResults(
      artifact(
        [makeResult(kept, { testKey: "CALC-1" }), makeResult(excluded, { testKey: "CALC-2" })],
        [{ scenario: excluded, testKey: "CALC-2", state: "duplicate-mapping", outcome: "exclude" }]
      )
    );
    expect(result.publishable.map((r) => r.testKey)).toEqual(["CALC-1"]);
    expect(result.excludedCount).toBe(1);
    expect(result.unmappedCount).toBe(0);
  });

  it("drops keyless results as unmapped, never as publishable", () => {
    const result = publishableResults(
      artifact([
        makeResult(ref("features/calc.feature", 3, "Add"), { testKey: "CALC-1" }),
        makeResult(ref("features/calc.feature", 8, "Sub")),
      ])
    );
    expect(result.publishable.map((r) => r.testKey)).toEqual(["CALC-1"]);
    expect(result.unmappedCount).toBe(1);
    expect(result.excludedCount).toBe(0);
  });

  it("counts a result that is both excluded and keyless as excluded, not unmapped (exclusion wins)", () => {
    const target = ref("features/calc.feature", 8, "Sub");
    const result = publishableResults(
      artifact([makeResult(target)], [{ scenario: target, state: "unmapped", outcome: "exclude" }])
    );
    expect(result.publishable).toEqual([]);
    expect(result.excludedCount).toBe(1);
    expect(result.unmappedCount).toBe(0);
  });

  it("uses the title fallback when an outline decision and captured result differ in line", () => {
    const sameName = ref("features/calc.feature", 12, "Add", "outline");
    const otherName = ref("features/calc.feature", 20, "Multiply", "scenario");
    const decisionRef = ref("features/calc.feature", 3, "Add", "outline");
    const result = publishableResults(
      artifact(
        [makeResult(sameName, { testKey: "CALC-1" }), makeResult(otherName, { testKey: "CALC-2" })],
        [{ scenario: decisionRef, testKey: "CALC-1", state: "incompatible-test-type", outcome: "exclude" }]
      )
    );
    expect(result.publishable.map((r) => r.testKey)).toEqual(["CALC-2"]);
    expect(result.excludedCount).toBe(1);
  });

  it("does not exclude a same-titled plain scenario for an outline decision", () => {
    const outline = ref("features/calc.feature", 12, "Repeated title", "outline");
    const plain = ref("features/calc.feature", 20, "Repeated title", "scenario");
    expect(sameScenario(outline, plain)).toBe(false);
    const result = publishableResults(
      artifact(
        [makeResult(outline, { testKey: "CALC-1" }), makeResult(plain, { testKey: "CALC-2" })],
        [{ scenario: outline, testKey: "CALC-1", state: "incompatible-test-type", outcome: "exclude" }]
      )
    );

    expect(result.publishable.map((entry) => entry.testKey)).toEqual(["CALC-2"]);
    expect(result.excludedCount).toBe(1);
  });

  it("keeps an exact exclusion when the test key changes", () => {
    const scenario = ref("features/calc.feature", 5, "Add", "scenario");
    const result = publishableResults(artifact(
      [makeResult(scenario, { testKey: "CALC-3" })],
      [{ scenario, testKey: "CALC-2", state: "invalid-key", outcome: "exclude" }]
    ));
    expect(result.publishable).toEqual([]);
    expect(result.excludedCount).toBe(1);
  });

  it("uses the mapped key to keep a same-titled outline out of another outline's exclusion", () => {
    const excluded = ref("features/calc.feature", 5, "Repeated title", "outline");
    const excludedResult = ref("features/calc.feature", 10, "Repeated title", "outline");
    const keptResult = ref("features/calc.feature", 30, "Repeated title", "outline");
    const result = publishableResults(
      artifact(
        [makeResult(excludedResult, { testKey: "CALC-1" }), makeResult(keptResult, { testKey: "CALC-2" })],
        [{ scenario: excluded, testKey: "CALC-1", state: "incompatible-test-type", outcome: "exclude" }]
      )
    );

    expect(result.publishable.map((entry) => entry.testKey)).toEqual(["CALC-2"]);
    expect(result.excludedCount).toBe(1);
  });

  it("keeps an unnamed mapped Examples block when preflight excludes the untraced outline rows", () => {
    const file = "features/calc.feature";
    const outline = ref(file, 3, "Divide", "outline");
    const block = ref(file, 9, "Divide", "examplesBlock");
    const result = publishableResults(
      artifact(
        [makeResult(outline), makeResult(block, { testKey: "CALC-2" })],
        [{ scenario: outline, state: "unmapped", outcome: "exclude" }]
      )
    );

    expect(result.publishable.map((entry) => entry.testKey)).toEqual(["CALC-2"]);
    expect(result.excludedCount).toBe(1);
  });

  it("reconciles exclusions without comparing every result with every decision", () => {
    let reads = 0;
    const count = 400;
    const results = Array.from({ length: count }, (_, index) =>
      makeResult(ref(`features/${index}.feature`, 3, "Add"), { testKey: `CALC-${index}` }));
    const decisions = results.map(({ scenario, testKey }): PreflightDecision => ({
      testKey, state: "invalid-key", outcome: "exclude",
      scenario: { ...scenario, get filePath() {reads += 1; return scenario.filePath;} },
    }));

    expect(publishableResults(artifact(results, decisions.slice(1))).publishable.map((r) => r.testKey)).toEqual(["CALC-0"]);
    expect(reads).toBeLessThan(count * 10);
  });

  it("honors an Examples-block exclusion after capture normalizes it to an outline result", () => {
    const block: ScenarioRef = {
      ...ref("features/calc.feature", 5, "Divide · edge cases", "examplesBlock"),
      outlineName: "Divide",
      examplesBlockName: "edge cases",
    };
    const captured = ref("features/calc.feature", 10, "Divide", "outline");
    const result = publishableResults(
      artifact(
        [makeResult(captured, { testKey: "CALC-1" })],
        [{ scenario: block, testKey: "CALC-1", state: "incompatible-test-type", outcome: "exclude" }]
      )
    );

    expect(result.publishable).toEqual([]);
    expect(result.excludedCount).toBe(1);
  });

  it("honors an Examples-block exclusion by test key when the captured outline names another file", () => {
    const block = ref("features/calc.feature", 12, "Divide · edge", "examplesBlock");
    const captured = makeResult(ref("features/moved.feature", 15, "Divide", "outline"), { testKey: "CALC-1" });
    const result = publishableResults(
      artifact([captured], [{ scenario: block, testKey: "CALC-1", state: "incompatible-test-type", outcome: "exclude" }])
    );
    expect(result).toMatchObject({ publishable: [], excludedCount: 1 });
  });

  it("does not exclude a same-named plain scenario at a different line", () => {
    const excluded = ref("features/calc.feature", 3, "Repeated title", "scenario");
    const kept = ref("features/calc.feature", 12, "Repeated title", "scenario");
    const result = publishableResults(
      artifact(
        [makeResult(excluded, { testKey: "CALC-1" }), makeResult(kept, { testKey: "CALC-2" })],
        [{ scenario: excluded, testKey: "CALC-1", state: "incompatible-test-type", outcome: "exclude" }]
      )
    );

    expect(result.publishable.map((entry) => entry.testKey)).toEqual(["CALC-2"]);
    expect(result.excludedCount).toBe(1);
  });

  it("ignores local-only decisions: only an exclude decision drops a result", () => {
    const localOnly = ref("features/calc.feature", 3, "Add");
    const result = publishableResults(
      artifact(
        [makeResult(localOnly, { testKey: "CALC-1" })],
        [{ scenario: localOnly, testKey: "CALC-1", state: "incompatible-test-type", outcome: "local-only" }]
      )
    );
    expect(result.publishable.map((r) => r.testKey)).toEqual(["CALC-1"]);
    expect(result.excludedCount).toBe(0);
  });
});

describe("publishableResults: outline exclusion (capture-path faithful)", () => {
  it.each([
    { mappedFirst: true, state: "unmapped", testKey: undefined },
    { mappedFirst: false, state: "unmapped", testKey: undefined },
    { mappedFirst: true, state: "duplicate-mapping", testKey: "PAY-11" },
    { mappedFirst: false, state: "duplicate-mapping", testKey: "PAY-11" },
  ] as const)(
    "publishes the mapped outline after excluding a same-title $state sibling (mapped first: $mappedFirst)",
    async ({ mappedFirst, state, testKey }) => {
      const filePath = "/repo/features/payments.feature";
      const outline = (method: string) => [
        "Scenario Outline: Pay with <method>",
        "  Given a purchase by <method>",
        "  Examples:",
        "    | method |",
        `    | ${method} |`,
      ].join("\n");
      const card = `@TEST_PAY-5\n${outline("card")}`;
      const cash = (testKey ? `@TEST_${testKey} @TEST_PAY-12\n` : "") + outline("cash");
      const cases = mappedFirst ? [card, cash] : [cash, card];
      const parsed = FeatureParser.create().parseFeatureContent(["Feature: Payments", ...cases].join("\n\n"))!;
      const rows = parsed.scenarios.filter(isOutlineExampleRow);
      const adapter = new XrayAdapter(ExtensionConfig.create(undefined, false));
      const snapshot = buildTraceabilitySnapshot(
        [{ filePath, scenarios: parsed.scenarios }], {}, adapter.keyGrammar
      );
      const selection: BatchSelection = { kind: "feature", filePath };

      await expect(runPreflightFlow(selection, {
        snapshot: () => snapshot,
        resolve: resolveBatchSelection,
        ui: {
          choose: async (items) => {
            expect(items).toHaveLength(2);
            expect(items).toContainEqual(expect.objectContaining({
              scenario: expect.objectContaining({ kind: "outline", name: "Pay with <method>" }),
              state: "ready", testKey: "PAY-5",
            }));
            const excluded = items.find((item) => item.state === state);
            expect(excluded?.scenario).toMatchObject({ kind: "outline", name: "Pay with <method>" });
            expect(excluded?.testKey).toBe(testKey);
            return { kind: "run", outcome: "exclude" };
          },
          repair: async () => undefined,
        },
        runner: {
          run: async (selection, invocations, decisions, reviewed) => {
            expect(invocations).toEqual([{ kind: "path-filter", target: filePath }]);
            expect(decisions).toMatchObject([{ state, outcome: "exclude" }]);
            expect(decisions[0]?.testKey).toBe(testKey);
            const run = new ArtifactBuilder(selection, artifactKeyResolver(reviewed), decisions);
            run.addShard({
              workingDir: "/repo",
              command: "playwright test",
              success: true,
              exitCode: 0,
              details: rows.map((row) => ({
                featurePath: filePath, lineNumber: row.lineNumber,
                scenarioName: row.substitutedName ?? row.name, outlineName: row.outlineName, status: "passed",
              })),
            });
            const captured = run.seal("complete");
            expect(captured.results).toHaveLength(2);
            const excluded = captured.results.find((result) => result.testKey === undefined);
            expect(excluded?.scenario.line).toBe(rows.find((row) => row.substitutedName === "Pay with cash")?.lineNumber);
            expect(excluded?.scenario.line).not.toBe(decisions[0]?.scenario.line);
            const result = publishableResults(captured);
            expect(result.publishable).toMatchObject([{ testKey: "PAY-5", iterations: [{ name: "Pay with card" }] }]);
            expect(summarizePublishable(result)).toMatchObject({ passed: 1, total: 1, excludedCount: 1, unmappedCount: 0 });
          },
        },
      })).resolves.toBe(true);
    }
  );

  it("drops an excluded outline whose captured rows resolve to the same declaration as preflight", () => {
    const feature = "/repo/features/math.feature";
    const declLine = 5;
    const exampleRowLine = 11;

    const excludeRef: ScenarioRef = {
      filePath: feature,
      line: declLine,
      name: "Divide",
      kind: "outline",
      outlineName: "Divide",
    };
    const details: ScenarioResult[] = [
      { featurePath: feature, lineNumber: exampleRowLine, scenarioName: "Example #1", outlineName: "Divide", status: "passed" },
      { featurePath: feature, lineNumber: exampleRowLine + 1, scenarioName: "Example #2", outlineName: "Divide", status: "passed" },
    ];
    const captured = buildArtifactResults(details, undefined, () => ({ scenario: excludeRef, testKey: "MATH-1" }));
    expect(captured.map((result) => result.scenario)).toEqual([excludeRef]);

    const result = publishableResults(
      artifact(captured, [{ scenario: excludeRef, testKey: "MATH-1", state: "duplicate-mapping", outcome: "exclude" }])
    );
    expect(result.publishable).toEqual([]);
    expect(result.excludedCount).toBe(1);
  });
});

describe("summarizePublishable", () => {
  it("tallies the publishable set by outcome and carries the honest not-publishable counts", () => {
    const reconciled = publishableResults(
      artifact(
        [
          makeResult(ref("f", 1, "a"), { testKey: "C-1", outcome: "passed" }),
          makeResult(ref("f", 2, "b"), { testKey: "C-2", outcome: "passed", flaky: true, attempts: 2 }),
          makeResult(ref("f", 3, "c"), { testKey: "C-3", outcome: "failed" }),
          makeResult(ref("f", 4, "d"), { testKey: "C-4", outcome: "timed-out" }),
          makeResult(ref("f", 5, "e"), { testKey: "C-5", outcome: "interrupted" }),
          makeResult(ref("f", 6, "g"), { testKey: "C-6", outcome: "skipped" }),
          makeResult(ref("f", 7, "h")),
          makeResult(ref("f", 8, "i"), { testKey: "C-8" }),
        ],
        [{ scenario: ref("f", 8, "i"), testKey: "C-8", state: "duplicate-mapping", outcome: "exclude" }]
      )
    );
    expect(publishDialogSubtitle(summarizePublishable(reconciled), 0)).toContain("1 flaky");
    expect(summarizePublishable(reconciled)).toEqual({
      total: 6,
      passed: 2,
      failed: 1,
      skipped: 1,
      timedOut: 1,
      interrupted: 1,
      flaky: 1,
      excludedCount: 1,
      unmappedCount: 1,
    });
  });
});

describe("isPublishable", () => {
  it("is true only for a complete run", () => {
    expect(isPublishable(artifact([]))).toBe(true);
    expect(isPublishable({ ...artifact([]), state: "cancelled" })).toBe(false);
    expect(isPublishable({ ...artifact([]), state: "partial" })).toBe(false);
  });
});

describe("publishDialogSubtitle", () => {
  const base: PublishableSummary = {
    total: 3,
    passed: 3,
    failed: 0,
    skipped: 0,
    timedOut: 0,
    interrupted: 0,
    flaky: 0,
    excludedCount: 0,
    unmappedCount: 0,
  };

  it("names timed-out and interrupted results in the publishable summary", () => {
    expect(publishDialogSubtitle({ ...base, total: 3, passed: 1, failed: 2, timedOut: 1, interrupted: 1 }, 0))
      .toBe("3 scenarios · 1 passed · 2 failed · 1 timed out · 1 interrupted");
  });

  it("shows the publishable headline and omits zero-count notes", () => {
    expect(publishDialogSubtitle(base, 0)).toBe("3 scenarios · 3 passed · 0 failed");
  });

  it("appends the honest not-publishable notes when non-zero", () => {
    const summary: PublishableSummary = {
      ...base,
      total: 1,
      passed: 1,
      skipped: 2,
      excludedCount: 2,
      unmappedCount: 1,
    };
    expect(publishDialogSubtitle(summary, 3)).toBe(
      "1 scenario · 1 passed · 0 failed · 2 skipped · 2 excluded by preflight · 1 unmapped not publishable · 3 changed or unverified (rerun before creating an execution)"
    );
  });
});

describe("defaultPublishSummary", () => {
  it("names the run date and the publishable count", () => {
    expect(defaultPublishSummary(Date.UTC(2026, 6, 22, 9, 0, 0), 4)).toBe("Specwright run 2026-07-22 (4 scenarios)");
    expect(defaultPublishSummary(Date.UTC(2026, 6, 22, 9, 0, 0), 1)).toBe("Specwright run 2026-07-22 (1 scenario)");
  });
});

describe("publishOutcomeLead", () => {
  const outcome = (key: string, imported = 3): PublishOutcome => ({
    ref: { kind: "execution", key },
    imported,
    warnings: [],
  });

  it("names the created execution and what the import carried", () => {
    expect(publishOutcomeLead(outcome("XNP-1"), { mode: "create-new", project: "XNP", summary: "s" })).toBe(
      "XNP-1 created: 3 results imported"
    );
  });

  it("counts a single result in the singular, whichever mode carried it", () => {
    expect(publishOutcomeLead(outcome("XNP-1", 1), { mode: "create-new", project: "XNP", summary: "s" })).toBe(
      "XNP-1 created: 1 result imported"
    );
    expect(publishOutcomeLead(outcome("XNP-1", 1), { mode: "append", executionKey: "XNP-1" })).toBe(
      "appended to XNP-1: 1 result"
    );
  });

  it("names the execution an append landed on", () => {
    expect(publishOutcomeLead(outcome("XNP-1"), { mode: "append", executionKey: "XNP-1" })).toBe(
      "appended to XNP-1: 3 results"
    );
  });

  // The response named no execution, so there is no key to print and none to invent.
  it("says the key is unknown rather than opening on a blank", () => {
    expect(publishOutcomeLead(outcome(""), { mode: "create-new", project: "XNP", summary: "s" })).toBe(
      `created ${UNKNOWN_EXECUTION}: 3 results imported`
    );
  });
});

// One predicate and one phrase behind every surface that has to speak about a reference the provider
// never named, so the toast, the board row, and the dialog's banners cannot drift apart.
describe("hasExecutionRef / executionLabel", () => {
  it("treats only the empty reference as unnamed", () => {
    expect(hasExecutionRef("XNP-1")).toBe(true);
    expect(hasExecutionRef("")).toBe(false);
  });

  it("prints the reference when there is one and the shared phrase when there is not", () => {
    expect(executionLabel("XNP-1")).toBe("XNP-1");
    expect(executionLabel("")).toBe(UNKNOWN_EXECUTION);
    expect(UNKNOWN_EXECUTION).toBe("an execution with no key");
  });
});

describe("publishRunLabel", () => {
  it("pairs the run's local time with its batch scope", () => {
    expect(publishRunLabel(Date.UTC(2026, 6, 22, 9, 0, 0), "all-mapped"))
      .toContain("All mapped scenarios");
    expect(publishRunLabel(Date.UTC(2026, 6, 22, 9, 0, 0), "scenario"))
      .toContain(" · Scenario");
    expect(publishRunLabel(Date.UTC(2026, 6, 22, 9, 0, 0), "future-scope"))
      .toContain(" · Future scope");
  });
});

describe("derivePublishProject", () => {
  function publishable(testKey: string): PublishableResult {
    return {
      scenario: { filePath: "/ws/a.feature", line: 1, name: testKey, kind: "scenario" },
      outcome: "passed",
      durationMs: 1,
      attempts: 1,
      flaky: false,
      evidenceRefs: [],
      testKey,
    };
  }

  it("derives the single distinct project from the run's keys and marks it a derivation", () => {
    expect(derivePublishProject([publishable("CALC-1"), publishable("CALC-2")], "PAY", projectFromKey)).toEqual({
      value: "CALC",
      fromDerivation: true,
    });
  });

  it("falls back to the setting (no derivation) when the keys span multiple projects", () => {
    expect(derivePublishProject([publishable("CALC-1"), publishable("SHOP-2")], "PAY", projectFromKey)).toEqual({
      value: "PAY",
      fromDerivation: false,
    });
  });

  it("falls back to the setting (no derivation) when there are no keys to derive from", () => {
    expect(derivePublishProject([], "PAY", projectFromKey)).toEqual({ value: "PAY", fromDerivation: false });
  });

  it("yields an empty, hintless value when multiple projects and no default setting", () => {
    expect(derivePublishProject([publishable("CALC-1"), publishable("SHOP-2")], "", projectFromKey)).toEqual({
      value: "",
      fromDerivation: false,
    });
  });

  it("cannot derive without a projectOf grammar, so it uses the setting", () => {
    expect(derivePublishProject([publishable("CALC-1")], "PAY", undefined)).toEqual({
      value: "PAY",
      fromDerivation: false,
    });
  });
});
