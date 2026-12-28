import * as vscode from "vscode";
import { Logger } from "../utils/logger";
import { errMsg, plural } from "../utils/text";
import { singleFlight } from "../utils/single-flight";
import { resolveBoardLink, scenarioDropId } from "../traceability/board-data";
import { BulkCreateResult, BulkCreateScenario, runBulkCreate } from "../traceability/bulk-create-flow";
import { containerMemberIssueId, runContainerCreate } from "../traceability/container-create-flow";
import { scenarioGherkinSlice } from "../parsers/gherkin-slice";
import {
  AuthoredTest,
  KeyGrammar,
  NewContainerSpec,
  RemoteSearchCapability,
  TestAuthoringCapability,
  TestCaseMetadata,
  TestContainerKind,
  TestContainerTarget,
  TraceabilityAdapter,
} from "../traceability/contracts";
import {
  RemoteWriteCancellation,
  runContainerAddCommand,
  runContainerWrite,
} from "./traceability-container-add-command";
import { PushGherkinOutcome, runPushGherkin } from "../traceability/push-gherkin";
import type { ScenarioRef } from "../traceability/scenario-ref";
import { remoteOutcomeUnknown, type WorkspaceTrust } from "../core/workspace-trust";
import { providerWarnings } from "../traceability/provider-warnings";
import { applyTagInsert, readCreateSource, tagTarget, titleRefusal } from "../traceability/tag-edit";
import type { TraceabilitySnapshot } from "../traceability/traceability-model";
import { captureConnection } from "./traceability-link-commands";
import { associateCreatedTests, prepareTestCreateAssociations, testCreateAssociationConfirmation, testCreateAssociationTargets } from "./test-create-associations";

// Everything here is read at call time: the subsystem is wired and the board opened long after the
// CommandManager builds this.
export interface AuthoringCommandDeps {
  readonly workspaceTrust: WorkspaceTrust;
  snapshot(): TraceabilitySnapshot | undefined;
  adapter(): TraceabilityAdapter | undefined;
  // The board's Mapping tab selections (scenario drop ids, test keys) and its project scope. The palette
  // entries and the board's own buttons read the same ones, so both create in the same place.
  selectedScenarios(): readonly string[];
  selectedTests(): readonly string[];
  targetProject(): string | undefined;
  credentialsPresent(): Promise<boolean>;
  // The normalized site, named in the confirm so the user sees which tracker is about to be written to.
  siteUrl(): string;
  // The additive snapshot merge a created key gets, shared with the single create flow.
  merge(key: string): void;
  // Records a standalone execution create in the publish ledger, so the Executions tab shows it and a
  // later publish can append to it. The ledger reads the account from the confirmed site.
  recordExecution(key: string, summary: string, site: string): Promise<void>;
  // A confirmed remote change omits diagnostics and always schedules a later read-only refresh.
  // A failed or ambiguous write supplies diagnostics, so only reindex evidence schedules recovery.
  // The callback never owns this command's write guard.
  scheduleProjectSync(project: string, diagnostics?: Iterable<string>): void;
}

const NO_SELECTION = "Select scenarios on the Coverage Board's Mapping tab first.";
const NO_TEST_SELECTION = "Select tests on the Coverage Board's Mapping tab first.";
const NO_ROW = "Push Scenario Text: use the Push button on a linked scenario row on the Coverage Board.";
const NOT_CONNECTED_FOR_PUSH = "Connect to your test tracker before pushing scenario text.";
const STALE_ROW = "That link is out of date because the board changed. Try again.";
const EXAMPLE_ROW =
  "Pushing text is not available for an example-row link. Link the outline itself to push its text.";
const RESYNC = "Sync traceability, then try again.";
const CONNECTION_CHANGED = "The tracker connection changed. Reopen the create action for the current connection.";

function* bulkFailures(result: BulkCreateResult): IterableIterator<string> {
  for (const failure of result.failed) {yield failure.reason;}
  if (result.uncertain) {yield result.uncertain.error.message;}
}

// Where a create is about to land, named the way every confirm names it: with the site when one is
// configured, so the user reads which tracker is being written to.
function projectTarget(site: string, project: string): string {
  return site !== "" ? `project ${project} on ${site}` : `project ${project}`;
}

// The write one container verb runs, and how that verb reads its own seam off a capability that need
// not expose it. Bound at read time so an adapter implementing the seam as a class method keeps its
// receiver, like the push path does.
type ContainerSeam = (spec: NewContainerSpec, signal?: AbortSignal) => Promise<AuthoredTest>;
type SeamOf = (authoring: TestAuthoringCapability) => ContainerSeam | undefined;

// The authoring commands: creating remote tests from local scenarios in bulk, pushing a scenario's text
// to its test, and gathering picked tests into a new container. The single-scenario create still lives
// on the link picker's create path.
export class TraceabilityAuthoringCommands {
  private inFlight: Promise<void> | undefined;
  private containerInFlight: Promise<void> | undefined;

  constructor(
    private readonly logger: Logger,
    private readonly deps: AuthoringCommandDeps
  ) {}

  /**
   * Create one remote test per scenario checked on the Coverage Board, in the board's selected project,
   * tagging each scenario as its test lands. Prechecks run before any remote call: a selection, an
   * authoring-capable connected adapter, and a target project. One modal confirms the whole batch, then
   * the sequential flow runs under a cancellable progress notification.
   *
   * Serialized: the palette entry and the board's button are two doors onto the same writes, and a
   * second batch over the same selection would create duplicate tests for scenarios the first has not
   * tagged yet, so an invocation while one is running joins it instead of starting another.
   */
  public bulkCreateTests(): Promise<void> {
    if (this.inFlight) {
      return this.inFlight;
    }
    this.inFlight = this.createFromSelection().finally(() => {
      this.inFlight = undefined;
    });
    return this.inFlight;
  }

  private async createFromSelection(): Promise<void> {
    const ids = this.deps.selectedScenarios();
    if (ids.length === 0) {
      vscode.window.showInformationMessage(NO_SELECTION);
      return;
    }
    const adapter = this.deps.adapter();
    const { site, current: connectionCurrent } = captureConnection(adapter, () => this.deps.adapter(), () => this.deps.siteUrl());
    const authoring = adapter?.testAuthoring;
    if (!adapter || !authoring || !(await this.deps.credentialsPresent())) {
      vscode.window.showInformationMessage("Connect to your test tracker before creating tests from scenarios.");
      return;
    }
    const providerLabel = adapter.label;
    const project = this.deps.targetProject();
    if (project === undefined) {
      vscode.window.showInformationMessage("Pick a project on the Coverage Board to create these tests in.");
      return;
    }
    const { scenarios, untitled } = await this.resolveScenarios(ids);
    const titleReason = untitled[0]?.reason;
    if (scenarios.length === 0 && titleReason) {vscode.window.showErrorMessage(`No test was created. ${titleReason}`); return;}
    if (scenarios.length === 0) {
      vscode.window.showWarningMessage("That selection is out of date because the board changed. Pick the scenarios again.");
      return;
    }
    if (!connectionCurrent()) {vscode.window.showWarningMessage(CONNECTION_CHANGED); return;}
    const targets = await prepareTestCreateAssociations(adapter, project, this.logger);
    if (targets === undefined) {return;}
    if (!(await this.confirm(project, scenarios.length, providerLabel, site, targets))) {
      return;
    }
    if (!connectionCurrent()) {vscode.window.showWarningMessage(CONNECTION_CHANGED); return;}
    const controller = new AbortController();
    const batch = await this.runBatch(scenarios, project, adapter, authoring, connectionCurrent, controller);
    const result = { ...batch, failed: [...untitled, ...batch.failed] };
    const untitledNote = titleReason ? ` ${untitled.length} ${plural(untitled.length, "has", "have")} no title. ${titleReason}` : "";
    const current = connectionCurrent();
    const last = result.authored.at(-1);
    const recovery = !current && last && !result.created.some(({ scenario }) => scenario === last.scenario)
      ? ` ${last.test.key ?? `Issue id ${last.test.issueId ?? "unreadable"}`} was created${site ? ` on ${site}` : ""}. Check the feature file and reconnect to that site before linking again.`
      : "";
    const stopped = result.uncertain !== undefined || result.rateLimit !== undefined;
    const skipped = (stopped || !current) && targets.length > 0
      ? ` Association not attempted for ${testCreateAssociationTargets(targets)}.` : "";
    // Counted against the selection, not the resolved list, so the scenarios that dropped out above
    // are named in the summary instead of vanishing from it.
    this.report(result, { selected: ids.length, dropped: ids.length - scenarios.length - untitled.length }, providerLabel, untitledNote + recovery + skipped);
    if (!current) {return;}
    if (!stopped) {
      await associateCreatedTests(adapter, targets, result.authored.map(({ test }) => test), project, this.logger, this.deps.workspaceTrust, controller.signal);
    }
    if (connectionCurrent()) {
      this.deps.scheduleProjectSync(project, result.authored.length > 0 ? undefined : bulkFailures(result));
    }
  }

  /**
   * Create one remote Test Set / Test Plan holding the tests checked on the Coverage Board, in the
   * board's selected project. Prechecks run before any remote call: a selection, an adapter exposing
   * that seam, credentials, and a target project; then the name prompt and one modal. The write itself
   * is all-or-nothing (`runContainerCreate`), so a checked test the snapshot has no issue id for stops
   * the batch before anything is created.
   */
  public createTestSet(): Promise<void> {
    return this.createContainer("Test Set", (authoring) => authoring.createTestSet?.bind(authoring));
  }

  public createTestPlan(): Promise<void> {
    return this.createContainer("Test Plan", (authoring) => authoring.createTestPlan?.bind(authoring));
  }

  public addToTestSet(): Promise<void> {
    return this.addToContainer("test-set", "Test Set");
  }

  public addToTestPlan(): Promise<void> {
    return this.addToContainer("test-plan", "Test Plan");
  }

  /**
   * Create one EMPTY remote Test Execution in the board's selected project and record it in the publish
   * ledger, so the Executions tab shows it as created-not-published and a later publish can append to it.
   * It holds no tests and no environments, so it reads no selection: the same prechecks as the container
   * verbs minus the selection, then the name prompt and one modal. A response with no readable key writes
   * no ledger entry, since there would be nothing to show or append to.
   */
  public createTestExecution(): Promise<void> {
    return this.guarded(() => this.executionInScope());
  }

  private createContainer(kind: string, seamOf: SeamOf): Promise<void> {
    return this.guarded(() => this.containerFromSelection(kind, seamOf));
  }

  private addToContainer(kind: TestContainerKind, noun: string): Promise<void> {
    return this.guarded(() => runContainerAddCommand(kind, noun, this.logger, this.deps));
  }

  // One guard for every container verb: they write to the same project from the same board, so a second
  // invocation joins whichever create is running rather than authoring a duplicate. The flow is a thunk,
  // so a joined invocation never even opens its prompts.
  private guarded(run: () => Promise<void>): Promise<void> {
    if (this.containerInFlight) {
      return this.containerInFlight;
    }
    this.containerInFlight = run().finally(() => {
      this.containerInFlight = undefined;
    });
    return this.containerInFlight;
  }

  private async containerFromSelection(kind: string, seamOf: SeamOf): Promise<void> {
    const keys = this.deps.selectedTests();
    if (keys.length === 0) {
      vscode.window.showInformationMessage(NO_TEST_SELECTION);
      return;
    }
    const target = await this.containerTarget(kind, seamOf);
    if (target === undefined) {
      return;
    }
    const { providerLabel, seam, project, site } = target;
    const countDetail = kind === "Test Set" ? undefined : `${keys.length} ${plural(keys.length, "test")}`;
    const summary = (await this.containerSummary(kind, project, countDetail))?.trim();
    if (summary === undefined || summary === "") {
      return;
    }
    const holding = `holding ${keys.length} selected ${plural(keys.length, "test")}`;
    if (!(await this.confirmContainer(kind, project, holding, providerLabel, site))) {
      return;
    }
    const snapshot = this.deps.snapshot();
    try {
      const outcome = await runContainerCreate(keys, project, summary, {
        issueIdFor: (key) => containerMemberIssueId(snapshot, key),
        create: (spec) => this.runCreate(kind, providerLabel, project, (signal) => seam(spec, signal)),
      });
      if (outcome.kind === "unresolved") {
        const unresolved = outcome.keys.join(", ");
        this.logger.warn(`Creating a ${kind} was blocked by tests with no synced issue id`, { keys: unresolved });
        vscode.window.showWarningMessage(
          `Nothing was created: there is no synced issue id for ${unresolved}, which is the only handle a ${kind} takes. ${RESYNC}`
        );
        return;
      }
      this.reportCreated(
        outcome.created,
        kind,
        providerLabel,
        (key) => `Created ${kind} ${key}${countDetail ? ` holding ${countDetail}` : ""}.`
      );
      this.deps.scheduleProjectSync(project);
    } catch (error) {
      this.deps.scheduleProjectSync(project, [errMsg(error)]);
      this.reportCreateFailure(kind, project, error);
    }
  }

  private async executionInScope(): Promise<void> {
    const kind = "Test Execution";
    const target = await this.containerTarget(kind, (authoring) => authoring.createTestExecution?.bind(authoring));
    if (target === undefined) {
      return;
    }
    const { providerLabel, seam, project, site } = target;
    const today = new Date().toISOString().slice(0, 10);
    const summary = (await this.containerSummary(kind, project, today))?.trim();
    if (summary === undefined || summary === "") {
      return;
    }
    if (!(await this.confirmContainer(kind, project, "with no tests yet", providerLabel, site))) {
      return;
    }
    try {
      const created = await this.runCreate(kind, providerLabel, project, (signal) =>
        seam({ project, summary }, signal)
      );
      if (created.key !== undefined) {
        await this.recordExecution(created.key, summary, site);
      }
      this.reportCreated(created, kind, providerLabel, (key) => `Created ${kind} ${key} in ${project}.`);
      if (site === this.deps.siteUrl()) {this.deps.scheduleProjectSync(project);}
    } catch (error) {
      this.deps.scheduleProjectSync(project, [errMsg(error)]);
      this.reportCreateFailure(kind, project, error);
    }
  }

  // The shared precheck behind every container verb: a connected adapter exposing this one's seam, and a
  // project to land in. Generic over the seam, since an execution takes a different spec than a container.
  private async containerTarget<T>(
    kind: string,
    seamOf: (authoring: TestAuthoringCapability) => T | undefined
  ): Promise<{ providerLabel: string; seam: T; project: string; site: string } | undefined> {
    const site = this.deps.siteUrl();
    const adapter = this.deps.adapter();
    const providerLabel = adapter?.label;
    const authoring = adapter?.testAuthoring;
    const seam = authoring ? seamOf(authoring) : undefined;
    if (providerLabel === undefined || seam === undefined || !(await this.deps.credentialsPresent())) {
      vscode.window.showInformationMessage(`Connect to your test tracker before creating a ${kind}.`);
      return undefined;
    }
    const project = this.deps.targetProject();
    if (project === undefined) {
      vscode.window.showInformationMessage(`Pick a project on the Coverage Board to create this ${kind} in.`);
      return undefined;
    }
    return { providerLabel, seam, project, site };
  }

  // The execution exists remotely by now, so a ledger write that fails costs only the Executions row: it
  // is logged, never turned into a failed create.
  private async recordExecution(key: string, summary: string, site: string): Promise<void> {
    try {
      await this.deps.recordExecution(key, summary, site);
    } catch (error) {
      this.logger.warn("Recording the created execution in the publish ledger failed", {
        key,
        error: errMsg(error),
      });
    }
  }

  private containerSummary(kind: string, project: string, detail?: string): Thenable<string | undefined> {
    return vscode.window.showInputBox({
      title: `Create ${kind}`,
      prompt: `Name the ${kind} to create in ${project}.`,
      value: `${project} ${kind}${detail ? ` (${detail})` : ""}`,
      validateInput: (text) => (text.trim() === "" ? `The ${kind} needs a name.` : undefined),
    });
  }

  private async confirmContainer(
    kind: string,
    project: string,
    holding: string,
    providerLabel: string,
    site: string
  ): Promise<boolean> {
    const siteCurrent = (): boolean => {
      if (site === this.deps.siteUrl()) {return true;}
      vscode.window.showWarningMessage(CONNECTION_CHANGED);
      return false;
    };
    if (!siteCurrent()) {return false;}
    const target = projectTarget(site, project);
    const action = `Create ${kind}`;
    const choice = await vscode.window.showWarningMessage(
      `Create a new ${providerLabel} ${kind} in ${target} ${holding}?`,
      { modal: true },
      action
    );
    return choice === action && siteCurrent();
  }

  private async runCreate<T>(
    kind: string,
    providerLabel: string,
    project: string,
    create: (signal: AbortSignal) => Promise<T>
  ): Promise<T> {
    return runContainerWrite(`Creating ${providerLabel} ${kind} in ${project}…`, create);
  }

  // Every container create reports the same way: bounded warning detail goes to the log while the toast
  // carries only a count. A response that carried no key is an honest gap rather than a failure, since
  // the issue exists
  // remotely either way. `landed` is the sentence for the readable case, which only the caller can word.
  private reportCreated(
    created: AuthoredTest,
    kind: string,
    providerLabel: string,
    landed: (key: string) => string
  ): void {
    const warnings = providerWarnings(created.warnings);
    if (warnings.count > 0) {
      this.logger.warn(`${providerLabel} returned warnings creating a ${kind}`, {
        warnings: warnings.detail,
        warningsOmitted: warnings.omitted,
      });
    }
    if (created.key === undefined) {
      const idNote = created.issueId !== undefined ? ` (issue id ${created.issueId})` : "";
      const warningNote = warnings.count > 0 ? ` ${warnings.summary} logged.` : "";
      vscode.window.showWarningMessage(
        `The ${kind} was created${idNote} but its key could not be read back, so it could not be named here.${warningNote}`
      );
      return;
    }
    const base = landed(created.key);
    vscode.window.showInformationMessage(
      warnings.count > 0 ? `${base} ${warnings.summary} logged.` : base
    );
  }

  private reportCreateFailure(kind: string, project: string, error: unknown): void {
    const ambiguity = remoteOutcomeUnknown(error);
    if (ambiguity) {
      vscode.window.showWarningMessage(`The ${kind} create outcome is unknown. ${ambiguity.recoveryMessage}`);
      return;
    }
    if (error instanceof RemoteWriteCancellation) {
      if (error.requestStarted) {
        vscode.window.showWarningMessage(
          `Cancelled while waiting for Xray. The ${kind} may still have been created; check in Jira before retrying.`
        );
      }
      return;
    }
    this.logger.error(`Creating a ${kind} failed`, { project, error: errMsg(error) });
    vscode.window.showErrorMessage(`Could not create this ${kind}: ${errMsg(error)}`);
  }

  /**
   * Push one mapped scenario's local Gherkin to its remote test. The board's row button is the only
   * entry point, passing its {scenario, key}; a message that arrives without them is pointed back at
   * the row. Nothing is written before a fresh read of the remote text agrees with the synced baseline
   * (`runPushGherkin`), and one modal names the test before that write.
   *
   * One push per remote test at a time: repeating a running push joins it, another scenario's push to the
   * same test is refused with a message, and a push to another test runs on its own.
   */
  public readonly pushScenarioText = singleFlight(
    (scenario?: string, key?: string) => JSON.stringify([scenario, key]),
    async (scenario?: string, key?: string) => {
      if (key === undefined) {return this.pushRow(scenario, key);}
      if (this.pushingTests.has(key)) {
        vscode.window.showWarningMessage(
          `This scenario's text was not sent to ${key} because another scenario's push to that test is still running. Push again when it finishes.`
        );
        return;
      }
      this.pushingTests.add(key);
      try {
        await this.pushRow(scenario, key);
      } finally {
        this.pushingTests.delete(key);
      }
    }
  );
  private readonly pushingTests = new Set<string>();

  private async pushRow(dropId: string | undefined, key: string | undefined): Promise<void> {
    if (dropId === undefined || key === undefined) {
      vscode.window.showInformationMessage(NO_ROW);
      return;
    }
    const adapter = this.deps.adapter();
    const remoteSearch = adapter?.remoteSearch;
    // Bound here so an adapter implementing the seam as a class method keeps its receiver.
    const pushGherkin = adapter?.testAuthoring?.pushGherkin?.bind(adapter.testAuthoring);
    if (!adapter || !pushGherkin || !remoteSearch || !(await this.deps.credentialsPresent())) {
      vscode.window.showInformationMessage(NOT_CONNECTED_FOR_PUSH);
      return;
    }
    const providerLabel = adapter.label;
    const link = resolveBoardLink(this.deps.snapshot(), dropId, key);
    if (!link) {
      vscode.window.showWarningMessage(STALE_ROW);
      return;
    }
    // An Examples-block link names a table, not a scenario: there is no text of its own to send, and
    // sending the whole outline would overwrite a test that only covers one block.
    if (link.scenario.kind === "examplesBlock") {
      vscode.window.showInformationMessage(EXAMPLE_ROW);
      return;
    }
    try {
      const local = await this.localGherkin(link.scenario);
      if (local === undefined) {
        this.logger.warn("The scenario a push named no longer opens at its recorded line", {
          scenario: link.scenario.name,
          key,
        });
        vscode.window.showWarningMessage(STALE_ROW);
        return;
      }
      if (!(await this.confirmPush(key, providerLabel))) {
        return;
      }
      const binding = adapter.automationBinding;
      const outcome = await runPushGherkin(link.meta ?? { key }, local, {
        readRemote: (target) => this.readRemote(remoteSearch, adapter.keyGrammar, target),
        pushGherkin,
        refresh: (target) => remoteSearch.mergeKeys([target]),
        ...(binding ? { classifyBinding: (meta: TestCaseMetadata) => binding.classify(meta) } : {}),
      });
      this.reportPush(outcome, providerLabel);
    } catch (error) {
      const ambiguity = remoteOutcomeUnknown(error);
      if (ambiguity) {
        vscode.window.showWarningMessage(`The outcome of pushing text to ${key} is unknown. ${ambiguity.recoveryMessage}`);
        return;
      }
      this.logger.error("Pushing scenario text failed", { key, error: errMsg(error) });
      vscode.window.showErrorMessage(`Could not push this scenario's text to ${key}: ${errMsg(error)}`);
    }
  }

  // The scenario's verbatim saved source, or undefined when the recorded line no longer opens it: text
  // sliced from a neighbouring scenario would overwrite the remote test with someone else's steps.
  private async localGherkin(ref: ScenarioRef): Promise<string | undefined> {
    const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(ref.filePath));
    const target = tagTarget(doc, ref);
    if ("lines" in target) {return scenarioGherkinSlice(target.lines, ref.line);}
    if (doc.isDirty) {throw new Error(target.error);}
    return undefined;
  }

  // The fresh single-key read behind every push decision: the adapter's own key lookup, unmerged, so a
  // blocked push leaves the stored baseline exactly as the last sync left it.
  private async readRemote(
    remoteSearch: RemoteSearchCapability,
    grammar: KeyGrammar,
    key: string
  ): Promise<TestCaseMetadata | undefined> {
    const canonical = grammar.canonicalizeKey(key);
    const result = await remoteSearch.search(key);
    return result.tests.find((test) => grammar.canonicalizeKey(test.key) === canonical);
  }

  private async confirmPush(key: string, providerLabel: string): Promise<boolean> {
    const site = this.deps.siteUrl();
    const target = site !== "" ? `${key} on ${site}` : key;
    const choice = await vscode.window.showWarningMessage(
      `Replace the text of ${providerLabel} test ${target} with this scenario's Gherkin?`,
      { modal: true },
      "Push text"
    );
    return choice === "Push text";
  }

  // A toast carries one line, so every outcome except the two clean ones (a push that landed and
  // refreshed, and a no-op) writes its own line to the log. Each blocked outcome names what actually
  // stopped the write, and only the one a sync can fix asks for one; a landed write is never reported as
  // a failure, even when the follow-up refresh could not run.
  private reportPush(outcome: PushGherkinOutcome, providerLabel: string): void {
    const clean = outcome.kind === "unchanged" || (outcome.kind === "pushed" && outcome.refreshError === undefined);
    if (!clean) {
      this.logger.warn("Pushing scenario text did not complete cleanly", {
        key: outcome.key,
        outcome: outcome.kind,
        ...("reason" in outcome ? { reason: outcome.reason } : {}),
        ...("refreshError" in outcome && outcome.refreshError !== undefined
          ? { refreshError: outcome.refreshError }
          : {}),
      });
    }
    if (outcome.kind === "pushed") {
      const message = `Pushed this scenario's text to ${outcome.key}.`;
      if (outcome.refreshError === undefined) {
        vscode.window.showInformationMessage(message);
      } else {
        vscode.window.showWarningMessage(
          `${message} The local baseline could not refresh, so sync to clear the drift badge.`
        );
      }
      return;
    }
    if (outcome.kind === "unchanged") {
      vscode.window.showInformationMessage(`${outcome.key} already matches this scenario's text.`);
      return;
    }
    if (outcome.kind === "unverified") {
      vscode.window.showErrorMessage(
        `The text was sent to ${outcome.key}, but ${providerLabel} did not read it back unchanged. Check the test before relying on it.`
      );
      return;
    }
    vscode.window.showWarningMessage(this.blockedMessage(outcome, providerLabel));
  }

  private blockedMessage(
    outcome: Extract<PushGherkinOutcome, { kind: "drift" | "no-baseline" | "no-remote-test" | "no-issue-id" | "wrong-test-type" }>,
    providerLabel: string
  ): string {
    if (outcome.kind === "drift") {
      return `Nothing was pushed: ${outcome.key} changed in ${providerLabel} since the last sync. ${RESYNC}`;
    }
    if (outcome.kind === "no-baseline") {
      return `Nothing was pushed: there is no synced copy of ${outcome.key} to compare against. ${RESYNC}`;
    }
    if (outcome.kind === "no-remote-test") {
      return `Nothing was pushed: ${providerLabel} has no test ${outcome.key} to write to.`;
    }
    if (outcome.kind === "no-issue-id") {
      return `Nothing was pushed: ${providerLabel} returned no issue id for ${outcome.key}, which is the only handle the write takes.`;
    }
    const testType = outcome.testType !== undefined ? `a ${outcome.testType} test` : "not a Gherkin test";
    return `Nothing was pushed: ${outcome.key} is ${testType} in ${providerLabel}, and only Gherkin tests can hold scenario text.`;
  }

  // Resolve the board's drop ids against the CURRENT snapshot and check that each feature file still
  // opens. A selection staged before a rebuild names a card that is gone, and a feature file can have
  // been deleted since the board painted it; both drop out here with a logged reason and are counted as
  // not attempted, rather than failing the whole batch. An untitled scenario comes back apart, already
  // refused, so the confirm never counts it.
  //
  // Descending line order within a file is load-bearing: an inserted tag line shifts everything below
  // it, so the batch writes bottom-up and no later write sits on a line its own predecessor moved.
  private async resolveScenarios(ids: readonly string[]): Promise<{ scenarios: BulkCreateScenario[]; untitled: BulkCreateResult["failed"] }> {
    const live = new Map((this.deps.snapshot()?.untraced ?? []).map((item) => [scenarioDropId(item.scenario), item.scenario]));
    const scenarios: BulkCreateScenario[] = [];
    const untitled: Array<BulkCreateResult["failed"][number]> = [];
    for (const id of ids) {
      const ref = live.get(id);
      if (ref === undefined) {
        this.logger.warn("A selected scenario is no longer on the board", { scenario: id });
        continue;
      }
      try {
        const reason = titleRefusal(await vscode.workspace.openTextDocument(vscode.Uri.file(ref.filePath)), ref);
        if (reason) {untitled.push({ scenario: { ref }, reason });} else {scenarios.push({ ref });}
      } catch (error) {
        this.logger.warn("A selected scenario's feature file could not be read", {
          scenario: ref.name,
          error: errMsg(error),
        });
      }
    }
    scenarios.sort((a, b) => a.ref.filePath.localeCompare(b.ref.filePath) || b.ref.line - a.ref.line);
    return { scenarios, untitled };
  }

  // Read under the tag write's own guard just before the create, because lines move: nothing is created
  // that could not be tagged. A refusal is shown once per file and reason, not per scenario.
  private async readSource({ ref }: BulkCreateScenario, grammar: KeyGrammar, shown: Set<string>): Promise<string> {
    try {
      return (await readCreateSource(ref, grammar)).gherkin;
    } catch (error) {
      const message = `No test was created for some scenarios in ${vscode.workspace.asRelativePath(vscode.Uri.file(ref.filePath))}: ${errMsg(error)}`;
      if (!shown.has(message)) {vscode.window.showErrorMessage(message);}
      shown.add(message);
      throw error;
    }
  }

  private async confirm(project: string, count: number, providerLabel: string, site: string, targets: readonly TestContainerTarget[]): Promise<boolean> {
    const target = projectTarget(site, project);
    const choice = await vscode.window.showWarningMessage(
      `Create ${count} new ${providerLabel} ${plural(count, "test")} in ${target}, one per selected scenario?${testCreateAssociationConfirmation(targets)}`,
      { modal: true },
      "Create tests"
    );
    return choice === "Create tests";
  }

  private runBatch(
    scenarios: readonly BulkCreateScenario[],
    project: string,
    adapter: TraceabilityAdapter,
    authoring: NonNullable<TraceabilityAdapter["testAuthoring"]>,
    connectionCurrent: () => boolean,
    controller: AbortController
  ): Thenable<BulkCreateResult> {
    const refusals = new Set<string>();
    const requireConnection = (): true => {
      if (!connectionCurrent()) {
        controller.abort();
        throw new Error(CONNECTION_CHANGED);
      }
      return true;
    };
    return vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.Notification,
        title: `Creating ${adapter.label} tests in ${project}…`,
        cancellable: true,
      },
      (progress, token) => {
        token.onCancellationRequested(() => controller.abort());
        if (token.isCancellationRequested) {controller.abort();}
        return runBulkCreate(
          scenarios,
          project,
          {
            readSource: (scenario) => this.readSource(scenario, adapter.keyGrammar, refusals),
            createTest: (spec, signal) => {
              requireConnection();
              return authoring.createTest(spec, signal);
            },
            insertTag: async (scenario, key) => {
              try {
                return await applyTagInsert(scenario.ref, key, adapter.keyGrammar, this.deps.workspaceTrust, { ownsConnection: connectionCurrent });
              } finally {
                if (!connectionCurrent()) {controller.abort();}
              }
            },
            merge: (key) => {
              if (connectionCurrent()) {this.deps.merge(key);}
            },
            report: (scenario, index) => {
              progress.report({
                message: `${index + 1}/${scenarios.length} ${scenario.ref.name}`,
                increment: index === 0 ? 0 : 100 / scenarios.length,
              });
            },
          },
          controller.signal
        );
      }
    );
  }

  // One summary after the loop. A toast cannot carry N reasons, so every anomaly writes its own reason
  // to the log (a failed item here, an entry dropped at resolve time there) and the toast offers the
  // route whenever a reason exists. The scenarios a cancellation never reached are counted from the
  // selection the batch started with, so a stopped batch never reads as a whole one; they log nothing,
  // since there is nothing to say about them beyond the count.
  private report(
    result: BulkCreateResult,
    counts: { selected: number; dropped: number },
    providerLabel: string,
    recovery: string
  ): void {
    for (const failure of result.failed) {
      this.logger.warn("Creating a test from a scenario failed", {
        scenario: failure.scenario.ref.name,
        reason: failure.reason,
      });
    }
    const warned = result.authored.filter(({ test }) => test.warnings.length > 0);
    for (const { scenario, test } of warned) {
      const warnings = providerWarnings(test.warnings);
      this.logger.warn(`${providerLabel} returned warnings creating a test`, {
        scenario: scenario.ref.name,
        ...(test.key !== undefined ? { key: test.key } : {}),
        warnings: warnings.detail,
        warningsOmitted: warnings.omitted,
      });
    }
    const ambiguity = result.uncertain;
    const notAttempted = counts.selected - result.created.length - result.failed.length - (ambiguity ? 1 : 0);
    const start = ambiguity ? "Confirmed creation of" : "Created";
    const parts = [`${start} ${result.authored.length} ${providerLabel} ${plural(result.authored.length, "test")}`];
    if (result.created.length !== result.authored.length) {
      parts.push(`${result.created.length} scenarios linked`);
    }
    if (result.failed.length > 0) {
      parts.push(`${result.failed.length} ${plural(result.failed.length, "scenario")} failed`);
    }
    if (notAttempted > 0) {
      parts.push(`${notAttempted} not attempted`);
    }
    if (warned.length > 0) {
      const warningCount = warned.reduce((count, { test }) => count + test.warnings.length, 0);
      parts.push(`${warningCount} provider ${plural(warningCount, "warning")} on ${warned.length} remote ${plural(warned.length, "create")}`);
    }
    const unknownNote = ambiguity
      ? ` The create outcome is unknown for “${ambiguity.scenario.ref.name}”. ${ambiguity.error.recoveryMessage}` : "";
    const waitNote = result.rateLimit === undefined ? "" : ` ${result.rateLimit}`;
    const summary = `${parts.join(", ")}.${unknownNote}${waitNote}${recovery}`;
    if (parts.length === 1 && !ambiguity && recovery === "") {
      vscode.window.showInformationMessage(summary);
      return;
    }
    const logged = result.failed.length > 0 || counts.dropped > 0 || warned.length > 0;
    Promise.resolve(vscode.window.showWarningMessage(summary, ...(logged ? ["Show Output"] : [])))
      .then((pick) => {
        if (pick === "Show Output") {
          this.logger.showOutput();
        }
      })
      .catch((error) => {
        this.logger.warn("Showing the bulk create summary failed", { error: errMsg(error) });
      });
  }
}
