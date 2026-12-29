export type LogicalTestStatus = "passed" | "failed" | "skipped";

export const TEST_OUTCOME_SEVERITY = { passed: 0, skipped: 1, interrupted: 2, "timed-out": 3, failed: 4 } as const;

type TestOutcome = keyof typeof TEST_OUTCOME_SEVERITY;

export function worstTestOutcome(first: TestOutcome, second: TestOutcome): TestOutcome {
  return TEST_OUTCOME_SEVERITY[second] > TEST_OUTCOME_SEVERITY[first] ? second : first;
}

/** Resolve Playwright's actual and expected statuses into the user-visible scenario status. */
export function resolveTestStatus(
  actual: string | undefined,
  expected: string | undefined = "passed"
): LogicalTestStatus {
  const current = actual?.toLowerCase();
  if (current === "skipped" || current === "interrupted") {return "skipped";}
  return current === (expected ?? "passed").toLowerCase() ? "passed" : "failed";
}

/** An outline's declaration, unlike its generated example title, is stable across substitutions. */
export function scenarioTitleKey(name: string, outlineName?: string): string {
  return outlineName === undefined ? `scenario:${name}` : `outline:${outlineName}`;
}
