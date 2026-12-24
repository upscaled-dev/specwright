export type LogicalTestStatus = "passed" | "failed" | "skipped";

/** Resolve Playwright's actual and expected statuses into the user-visible scenario status. */
export function resolveTestStatus(
  actual: string | undefined,
  expected: string | undefined = "passed"
): LogicalTestStatus {
  const current = actual?.toLowerCase();
  if (current === "skipped") {return "skipped";}
  return current === (expected ?? "passed").toLowerCase() ? "passed" : "failed";
}

/** An outline's declaration, unlike its generated example title, is stable across substitutions. */
export function scenarioTitleKey(name: string, outlineName?: string): string {
  return outlineName === undefined ? `scenario:${name}` : `outline:${outlineName}`;
}
