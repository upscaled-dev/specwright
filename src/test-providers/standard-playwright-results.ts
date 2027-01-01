import { randomUUID } from "node:crypto";
import * as path from "node:path";
import type { LocatedPlaywrightCase } from "../core/standard-playwright/collection";
import { playwrightCaseLabel, playwrightProjectLabel } from "../core/standard-playwright/collection-report";
import { proofDigest, type ProofCase } from "../core/standard-playwright/evidence";
import type { ProofResult } from "../core/standard-playwright/result";
import type { CapturedFailure, DefectHistory } from "../defects/defect-history";
import type { FailureTarget } from "../defects/defect-navigation";
import type { TestInsights } from "../test-insights/panel";
import type { InsightStatus } from "../webview/test-insights-protocol";
import type { Logger } from "../utils/logger";
import { errMsg, truncate } from "../utils/text";
import { DEFECT_SUMMARY_LIMIT } from "../webview/defects-protocol";

type SelectedRun = NonNullable<LocatedPlaywrightCase["run"]>;

function caseId(workspace: string, config: string, selected: ProofCase, environment: string): string {
  return proofDigest(JSON.stringify(["standard-playwright", workspace, config, selected.project,
    path.relative(workspace, selected.file), selected.titlePath, selected.repeat, environment]));
}

export class StandardPlaywrightResults {
  constructor(
    private readonly defects: Pick<DefectHistory, "record" | "ready" | "list">,
    private readonly insights: Pick<TestInsights, "record" | "latestPlaywrightFailure">,
    private readonly environment: (root: string) => string,
    private readonly logger: Logger,
  ) {}

  public async record(
    run: SelectedRun, result: ProofResult, sourceFingerprint: string, timing: { startedAt: number; elapsedMs: number },
  ): Promise<void> {
    const { selected, attempts } = result;
    const { workspace, inventory } = run;
    const environment = this.environment(workspace);
    const id = randomUUID();
    const playwrightCaseId = caseId(workspace, inventory.configFile, selected, environment);
    const name = playwrightCaseLabel(selected);
    const project = playwrightProjectLabel(selected.project);
    const source = path.relative(workspace, selected.file);
    const location = `${source}:${selected.line}:${selected.column}`;
    const title = truncate(`${project} · ${name}`, DEFECT_SUMMARY_LIMIT);
    const timedOut = attempts.at(-1)?.status === "timedOut";
    const status: InsightStatus = result.status === "passed" ? (attempts.length > 1 ? "R" : "P") : timedOut ? "T" : "F";
    const failures: CapturedFailure[] = result.status === "failed" ? [{
      id, name, project, environment: environment.trim().slice(0, 160),
      source, sourceRoot: workspace, sourceLine: selected.line, sourceColumn: selected.column, sourceFingerprint,
      attempt: attempts.length, outcome: timedOut ? "timed-out" : "failed", error: result.error,
      steps: [], evidence: [],
    }] : [];
    await Promise.all([
      this.defects.record({
        id, name: title, createdAt: timing.startedAt, count: 1, omitted: 0, failures,
        pinned: false, status: result.status, playwrightCaseId, playwrightSuperseded: false,
        ...(result.status === "passed" ? { playwrightSource: location } : {}),
      }).catch((error: unknown) => this.logger.warn(`Could not save the Playwright run in Defects: ${errMsg(error)}`)),
      this.insights.record({
        id, ...timing, title, state: "complete", count: 1, origin: "specwright", runner: "playwright",
        results: [{
          id: playwrightCaseId, name, project, environment: environment.trim().slice(0, 160),
          source: location, context: path.basename(workspace),
          configuration: path.relative(workspace, inventory.configFile), status, durationMs: null, attempts: attempts.length,
        }],
      }),
    ]);
  }

  public async failure(run: SelectedRun): Promise<FailureTarget | undefined> {
    const id = caseId(run.workspace, run.inventory.configFile, run.selected, this.environment(run.workspace));
    const [insight] = await Promise.all([
      this.insights.latestPlaywrightFailure(id).catch(() => undefined),
      this.defects.ready().catch(() => undefined),
    ]);
    if (!insight) {return undefined;}
    const latest = this.defects.list().find(({ playwrightCaseId }) => playwrightCaseId === id);
    if (latest?.id !== insight.id || latest.status !== "failed" || latest.playwrightSuperseded
        || latest.count !== 1 || latest.omitted !== 0 || latest.failures.length !== 1) {return undefined;}
    const [failure] = latest.failures;
    const outcome = insight.status === "F" ? "failed" : "timed-out";
    return failure?.id === latest.id && failure.outcome === outcome
      ? { runId: latest.id, failureId: failure.id } : undefined;
  }
}
