import type { AuthoredTest, NewTestSpec } from "./contracts";
import { rateLimitRefusal, remoteOutcomeUnknown, type RemoteOutcomeUnknownError } from "../core/workspace-trust";
import { errMsg } from "../utils/text";
import { createAndTagTest } from "./link-scenario";
import type { ScenarioRef } from "./scenario-ref";
import type { TagWrite } from "./tag-edit";

// One selected scenario to author a test from, and the saved text that listed it, at that line, as untagged.
export interface BulkCreateScenario {
  readonly ref: ScenarioRef;
  readonly untaggedIn: string;
}

export interface BulkCreateDeps {
  // The scenario's text, read immediately before its create, because lines move: this batch's own
  // saves shift them, and so does any edit from outside. Rejects when it could not be tagged.
  readSource(scenario: BulkCreateScenario): Promise<string>;
  createTest(spec: NewTestSpec, signal?: AbortSignal): Promise<AuthoredTest>;
  // The truthful tag write (tag-edit's spine), which finds the scenario again because the file can change during
  // the create. "rejected" means it does not hold the link the summary would claim; `onRefused` hears why.
  insertTag(scenario: BulkCreateScenario, key: string, onRefused: (reason: string, applied?: boolean) => void): Promise<TagWrite<"inserted">>;
  merge(key: string): void;
  // Called before each item, so the progress UI can name the scenario about to be created.
  report(scenario: BulkCreateScenario, index: number): void;
}

export interface BulkCreateResult {
  readonly created: ReadonlyArray<{ scenario: BulkCreateScenario; key: string }>;
  readonly failed: ReadonlyArray<{ scenario: BulkCreateScenario; reason: string }>;
  readonly authored: ReadonlyArray<{ scenario: BulkCreateScenario; test: AuthoredTest }>;
  readonly uncertain?: { readonly scenario: BulkCreateScenario; readonly error: RemoteOutcomeUnknownError };
  // Why the batch stopped early. The refused scenario is in `failed`; the ones after it were never sent.
  readonly rateLimit?: string | undefined;
}

/**
 * Create one remote test per selected scenario, tagging each scenario as its test lands. The loop is
 * SEQUENTIAL by design: every create and its tag write settle before the next item starts, so an abort
 * stops between items and never mid-write, and whatever already happened is still reported.
 *
 * A scenario whose source is refused is failed WITHOUT a remote call: the batch wrote those
 * locations down before the confirm, and tagging a line that now belongs to another scenario would
 * corrupt the file. Both dishonest outcomes after a create count as failures with the created key
 * named, because the remote test exists while nothing local points at it: a create that answers no
 * readable key (nothing to tag with) and a refused tag write. The refused write still merges the key,
 * like the single create flow does, so the link picker can attach it without a full sync.
 */
export async function runBulkCreate(
  scenarios: readonly BulkCreateScenario[],
  project: string,
  deps: BulkCreateDeps,
  signal: AbortSignal
): Promise<BulkCreateResult> {
  const created: Array<{ scenario: BulkCreateScenario; key: string }> = [];
  const failed: Array<{ scenario: BulkCreateScenario; reason: string }> = [];
  const authored: Array<{ scenario: BulkCreateScenario; test: AuthoredTest }> = [];
  for (const [index, scenario] of scenarios.entries()) {
    if (signal.aborted) {
      break;
    }
    let write: TagWrite<"inserted"> | undefined;
    let refusal = "the feature file edit was not applied";
    try {
      deps.report(scenario, index);
      const gherkin = await deps.readSource(scenario);
      const test = await createAndTagTest(
        { project, summary: scenario.ref.name, gherkin },
        {
          createTest: async (input, abort) => {
            const test = await deps.createTest(input, abort);
            authored.push({ scenario, test });
            return test;
          },
          insertTag: async (key) => {
            try {
              write = await deps.insertTag(scenario, key, (reason, applied) => {refusal = applied ? reason : `${refusal}: ${reason}`;});
            } catch (error) {
              write = "rejected";
              refusal += `: ${errMsg(error)}`;
            }
          },
          merge: deps.merge,
        },
        signal
      );
      if (test.key === undefined) {
        const idNote = test.issueId !== undefined ? ` (issue id ${test.issueId})` : "";
        failed.push({ scenario, reason: `the test was created${idNote} but its key could not be read back, so no tag was inserted` });
      } else if (write === "rejected") {
        failed.push({ scenario, reason: `${test.key} was created, but ${refusal}` });
      } else {
        created.push({ scenario, key: test.key });
      }
    } catch (error) {
      const ambiguity = remoteOutcomeUnknown(error);
      if (ambiguity) {return { created, failed, authored, uncertain: { scenario, error: ambiguity } };}
      failed.push({ scenario, reason: errMsg(error) });
      const rateLimit = rateLimitRefusal(error);
      if (rateLimit !== undefined) {return { created, failed, authored, rateLimit };}
    }
  }
  return { created, failed, authored };
}
