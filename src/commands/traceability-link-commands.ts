import * as vscode from "vscode";
import { projectTarget } from "./traceability-container-add-command";
import { ExtensionConfig } from "../core/extension-config";
import {
  BoardDropResolution,
  resolveBoardDrop,
  resolveBoardUnlink,
} from "../traceability/board-data";
import { BoardPanel } from "../traceability/board-panel";
import { AuthoredTest, KeyGrammar, NewTestSpec, TestContainerTarget, TraceabilityAdapter } from "../traceability/contracts";
import { LinkedRow, runLinkPickerFlow } from "../traceability/link-picker-flow";
import {
  authorScenarioTest,
  AuthorScenarioTestUi,
  buildTestTag,
  inheritedTestRefusal,
  linkScenarioPicks,
  ownTestKeys,
  testKeys,
} from "../traceability/link-scenario";
import {
  linkedTestsForScenario,
  ScenarioRef,
  TraceabilitySnapshot,
} from "../traceability/traceability-model";
import {
  applyTagInsert as insertTag,
  applyTagRemove as removeTag,
  readCreateSource,
  tagTarget,
  TagWrite,
} from "../traceability/tag-edit";
import { Logger } from "../utils/logger";
import { errMsg } from "../utils/text";
import { remoteOutcomeUnknown, type WorkspaceTrust } from "../core/workspace-trust";
import { providerWarnings } from "../traceability/provider-warnings";
import { associateCreatedTests, prepareTestCreateAssociations, testCreateAssociationConfirmation } from "./test-create-associations";

const REJECTED_WRITE = "the feature file edit was not applied";
const TAG_NOT_ON_SCENARIO =
  "its tag is not directly above this scenario. If the scenario inherits a tag above Feature: or Rule:, edit that tag by hand";
const SCENARIO_LOST =
  "the scenario could not be found after the file changed. Reopen the picker from its current row.";

// Carries its own toast text out of the create flow. The remote test exists, so the generic create
// failure wording would invite a duplicate-creating retry.
class TagWriteRejected extends Error {}

export interface TraceabilityLinkCommandDeps {
  readonly config: ExtensionConfig;
  readonly fallbackAdapter: () => TraceabilityAdapter;
  readonly activeAdapter: () => TraceabilityAdapter | undefined;
  readonly snapshot: () => TraceabilitySnapshot | undefined;
  readonly board: () => BoardPanel;
  readonly siteUrl: () => string;
  readonly workspaceTrust: WorkspaceTrust;
  readonly scheduleProjectSync: (project: string, diagnostics?: Iterable<string>) => void;
  // A created key's best-effort metadata read stays part of the owning board mutation, so the
  // project sync queued behind it cannot race and overwrite a newer targeted merge.
  readonly trackReconciliation: (run: () => Promise<void>) => void;
}

function* createDiagnostics(test: AuthoredTest | undefined, failure: string | undefined): IterableIterator<string> {
  if (failure !== undefined) {yield failure;}
  for (const warning of test?.warnings ?? []) {yield warning;}
}

function issueKeyFromArg(arg: unknown): string | undefined {
  if (typeof arg === "string") {return arg;}
  const key = (arg as { testKey?: unknown } | undefined)?.testKey;
  return typeof key === "string" ? key : undefined;
}

// The traceability tree passes its untraced or mapped node; a palette invocation has none.
export function scenarioRefFromArg(arg: unknown): ScenarioRef | undefined {
  const node = arg as
    | { kind?: string; item?: { scenario?: ScenarioRef }; link?: { scenario?: ScenarioRef } }
    | undefined;
  if (node?.kind === "untraced") {return node.item?.scenario;}
  if (node?.kind === "link") {return node.link?.scenario;}
  return undefined;
}

/** Holds only while `owner` stays the active adapter on the site it was captured with. Once lost, it stays lost. */
export function captureConnection(
  owner: TraceabilityAdapter | undefined,
  activeAdapter: () => TraceabilityAdapter | undefined,
  siteUrl: () => string
): { site: string; current: () => boolean } {
  const site = siteUrl();
  let current = true;
  return { site, current: () => {
    current = current && activeAdapter() === owner && siteUrl() === site;
    return current;
  } };
}

// A closed document keeps its version, so the version alone cannot vouch for the text on disk.
function unchangedSince(doc: vscode.TextDocument): () => boolean {
  const { version } = doc;
  return () => !doc.isClosed && !doc.isDirty && doc.version === version;
}

// Runs one tag write and pairs its outcome with the reason to show should it be a refusal.
async function withRefusal<Outcome>(
  write: (onRefused: (reason: string, applied?: boolean) => void) => Promise<Outcome>
): Promise<{ outcome: Outcome; refusal: string; applied: boolean }> {
  let refusal = REJECTED_WRITE;
  let applied = false;
  const outcome = await write((reason, reached = false) => {
    refusal = reason;
    applied = reached;
  });
  return { outcome, refusal, applied };
}

export class TraceabilityLinkCommands {
  constructor(
    private readonly logger: Logger,
    private readonly deps: TraceabilityLinkCommandDeps
  ) {}

  public async openIssueInTracker(...args: unknown[]): Promise<void> {
    const key = issueKeyFromArg(args[0]);
    if (!key) {
      vscode.window.showErrorMessage("Open in tracker: no issue key on this item.");
      return;
    }
    await this.browseIssue(this.deps.fallbackAdapter(), key);
  }

  public async browseIssue(adapter: TraceabilityAdapter, key: string): Promise<void> {
    const url = adapter.browseUrl({ key });
    if (!url) {
      vscode.window.showWarningMessage(
        "Set playwrightBddRunner.xray.siteUrl to open issues in the browser."
      );
      return;
    }
    await vscode.env.openExternal(vscode.Uri.parse(url));
  }

  public async copyIssueKey(...args: unknown[]): Promise<void> {
    const key = issueKeyFromArg(args[0]);
    if (!key) {
      vscode.window.showErrorMessage("Copy issue key: no issue key on this item.");
      return;
    }
    await vscode.env.clipboard.writeText(key);
    vscode.window.showInformationMessage(`Copied ${key}`);
  }

  public async linkScenario(...args: unknown[]): Promise<void> {
    const scenario = scenarioRefFromArg(args[0]);
    if (!scenario) {
      vscode.window.showInformationMessage(
        "Link Scenario: run this from a scenario row in the Traceability view."
      );
      return;
    }
    await this.linkScenarioForRef(scenario);
  }

  // Shared by the context-menu command and the preflight flow's repair outcome.
  public async linkScenarioForRef(scenario: ScenarioRef): Promise<void> {
    const owner = this.deps.activeAdapter();
    const adapter = owner ?? this.deps.fallbackAdapter();
    const connection = this.captureConnection(owner);
    const metadata = adapter.metadata;
    if (!metadata) {
      vscode.window.showInformationMessage(
        "Connect to your test tracker and run Sync before linking scenarios."
      );
      return;
    }
    const picks = linkScenarioPicks(metadata.snapshot());
    if (picks.length === 0 && !adapter.remoteSearch) {
      vscode.window.showInformationMessage("No synced tests to link yet. Run Sync first.");
      return;
    }

    const snapshot = this.deps.snapshot();
    const linkedTests: LinkedRow[] = linkedTestsForScenario(
      snapshot?.links ?? [],
      scenario
    ).map((link) => ({
      key: link.testKey,
      ...(link.meta?.summary !== undefined ? { summary: link.meta.summary } : {}),
      ...(link.remoteMissing ? { remoteMissing: true } : {}),
    }));
    const ui = this.deps.board().link.begin({
      title: `Link scenario to ${adapter.label} test`,
      searchPlaceholder: `Search ${adapter.label} tests`,
    });
    // An unlink moves the scenario, and can leave it where nothing tells it from a namesake.
    let target: ScenarioRef | undefined = scenario;
    const refuseLost = (action: string): void => {
      vscode.window.showErrorMessage(`${action}: ${SCENARIO_LOST}`);
    };
    await runLinkPickerFlow({
      ui,
      linkedTests,
      orphanSuggestions: (snapshot?.orphans ?? []).map((orphan) => ({
        key: orphan.testKey,
        summary: orphan.meta.summary,
      })),
      localCandidates: picks,
      syncedKeys: new Set(picks.map((pick) => pick.key)),
      ...(adapter.testAuthoring
        ? { createLabel: `Create new ${adapter.label} test from this scenario…` }
        : {}),
      ...(adapter.remoteSearch ? { remoteSearch: adapter.remoteSearch } : {}),
      linkExisting: async (key, synced) => {
        if (!target) {refuseLost(`Could not link ${key}`); return;}
        await this.linkExisting(target, key, synced, adapter, connection);
      },
      createNew: async () => {
        if (!target) {refuseLost(`Could not create the ${adapter.label} test`); return;}
        await this.createTestFromScenario(adapter, target, connection);
      },
      openLinked: (key) => {
        this.browseIssue(adapter, key).catch((error) => {
          this.logger.warn("Opening the linked issue failed", { error: errMsg(error) });
        });
      },
      unlink: async (key) => {
        if (!target) {throw new Error(SCENARIO_LOST);}
        const grammar = adapter.keyGrammar;
        const canonicalKey = grammar.canonicalizeKey(key);
        let remainsLinked: boolean | undefined;
        await this.applyTagRemove(target, key, grammar, (saved) => {
          target = saved?.ref;
          if (!saved) {return;}
          const { lines, ref } = saved;
          remainsLinked = ref.kind === "examplesBlock"
            ? ownTestKeys(lines, ref.line, grammar).includes(canonicalKey)
            : testKeys(lines, ref.line, grammar).has(canonicalKey);
        });
        if (remainsLinked === undefined) {throw new Error(SCENARIO_LOST);}
        return remainsLinked;
      },
      logSearchError: (error) =>
        this.logger.warn("Xray remote search failed", { error: errMsg(error) }),
      logUnlinkError: (error) => {
        this.logger.warn("Unlinking the scenario's test tag failed", { error: errMsg(error) });
        vscode.window.showErrorMessage(`Could not unlink the test tag: ${errMsg(error)}`);
      },
    });
  }

  private async linkExisting(
    scenario: ScenarioRef,
    key: string,
    synced: boolean,
    adapter: TraceabilityAdapter,
    { site, current: connectionCurrent }: ReturnType<typeof captureConnection>
  ): Promise<void> {
    const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(scenario.filePath));
    // The answer covers only the tags the question named, so an override needs the document it read.
    const sourceCurrent = unchangedSince(doc);
    // A scenario the guard turns down has nothing to ask about; the write below reports why.
    const target = tagTarget(doc, scenario);
    const keys = "lines" in target ? ownTestKeys(target.lines, scenario.line, adapter.keyGrammar) : [];
    const conflictingInheritance = "lines" in target &&
      inheritedTestRefusal(target.lines, scenario.line, adapter.keyGrammar, key);
    const override = keys.length > 1 && !conflictingInheritance;
    if (override && !(await this.confirmOverride(keys, adapter.keyGrammar.canonicalizeKey(key)))) {return;}
    const { outcome, refusal } = await withRefusal((onRefused) =>
      this.applyTagInsert(scenario, key, adapter.keyGrammar, { ...(override ? { sourceCurrent, override } : {}), ownsConnection: connectionCurrent, onRefused }));
    if (outcome === "unchanged") {
      vscode.window.showInformationMessage(`Scenario already linked to ${key}.`);
      return;
    }
    if (outcome === "rejected") {
      const reason = connectionCurrent() ? refusal
        : `the tracker connection changed${site ? ` from ${site}` : ""}. Check the feature file before linking again.`;
      vscode.window.showErrorMessage(`Could not link ${key}: ${reason}`);
      return;
    }
    if (!synced && connectionCurrent() && adapter.remoteSearch) {
      adapter.remoteSearch.mergeKeys([key]).catch((error) => {
        this.logger.warn("Xray metadata merge for a newly linked test failed", {
          error: errMsg(error),
        });
      });
    }
  }

  private async confirmOverride(keys: readonly string[], key: string): Promise<boolean> {
    const [question, action] = keys.includes(key)
      ? [`Scenario already linked to ${key}. Remove its other test tags?`, "Remove others"] as const
      : [`Replace all test tags on this scenario with ${key}?`, "Replace all"] as const;
    const choice = await vscode.window.showWarningMessage(
      question,
      {
        modal: true,
        detail: `The scenario has ${keys.length} test tags of its own: ${keys.join(", ")}. After this it has one of its own: ${key}. Specwright publishes a scenario only when it is linked to one test.`,
      },
      action
    );
    return choice === action;
  }

  private captureConnection(owner: TraceabilityAdapter | undefined): ReturnType<typeof captureConnection> {
    return captureConnection(owner, () => this.deps.activeAdapter(), () => this.deps.siteUrl());
  }

  // These delegates are deliberate spy seams proving that every caller shares tag-edit.
  private applyTagInsert(
    scenario: ScenarioRef,
    key: string,
    grammar: KeyGrammar,
    guard?: Parameters<typeof insertTag>[4]
  ): Promise<TagWrite<"inserted">> {
    this.deps.workspaceTrust.require();
    return insertTag(scenario, key, grammar, this.deps.workspaceTrust, guard);
  }

  // Callers only unlink a key the snapshot links, so anything short of a removed tag is a failure to report.
  private async applyTagRemove(
    scenario: ScenarioRef,
    key: string,
    grammar: KeyGrammar,
    onMoved?: Parameters<typeof removeTag>[4]
  ): Promise<"removed"> {
    this.deps.workspaceTrust.require();
    const { outcome, refusal } = await withRefusal((onRefused) =>
      removeTag(scenario, key, grammar, this.deps.workspaceTrust, onMoved, { onRefused }));
    if (outcome === "removed") {return outcome;}
    throw new Error(outcome === "unchanged" ? TAG_NOT_ON_SCENARIO : refusal);
  }

  private async createTestFromScenario(
    adapter: TraceabilityAdapter,
    scenario: ScenarioRef,
    { site, current: connectionCurrent }: ReturnType<typeof captureConnection>
  ): Promise<void> {
    const connectionChanged = "The tracker connection changed. Reopen the Link tab for the current connection.";
    if (!connectionCurrent()) {
      vscode.window.showWarningMessage(connectionChanged);
      return;
    }
    const authoring = adapter.testAuthoring;
    if (!authoring) {return;}
    const providerLabel = adapter.label;
    // Asked before the prompts, whose answers can trigger remote lookups, and again for the text itself.
    const refusal = await readCreateSource(scenario, adapter.keyGrammar).then(() => undefined, errMsg);
    if (refusal !== undefined) {
      this.logger.error("Create test from scenario failed", { error: refusal });
      vscode.window.showErrorMessage(`Could not create the ${providerLabel} test: ${refusal}`);
      return;
    }
    const project = await this.resolveProjectForCreate();
    if (project === undefined) {return;}
    const targets = await prepareTestCreateAssociations(adapter, project, this.logger);
    if (targets === undefined) {return;}

    const ui: AuthorScenarioTestUi = {
      confirm: () =>
        this.confirmCreateTest(project, site, scenario.name, providerLabel, targets),
      info: (message) => {
        vscode.window.showInformationMessage(message);
      },
      error: (message) => {
        vscode.window.showErrorMessage(message);
      },
    };
    const merge = (key: string): void => {
      if (connectionCurrent()) {this.merge(adapter, key);}
    };
    const linkRecovery = (test: AuthoredTest): string => {
      const receipt = test.key ?? (test.issueId ? `Issue id ${test.issueId}` : "The test");
      return `${receipt} was created${site ? ` on ${site}` : ""}. The tracker connection changed while linking. Check the feature file and reconnect to that site before linking again.`;
    };
    let authored: AuthoredTest | undefined;
    let failure: string | undefined;
    try {
      const { doc, gherkin } = await readCreateSource(scenario, adapter.keyGrammar);
      const sourceCurrent = unchangedSince(doc);
      const spec: NewTestSpec = {
        project,
        summary: scenario.name,
        gherkin,
      };
      await authorScenarioTest(spec, providerLabel, ui, {
        createTest: async (input, signal) => {
          if (!connectionCurrent()) {throw new Error(connectionChanged);}
          if (!sourceCurrent()) {throw new Error("The feature changed. Save it and reopen the Link tab.");}
          authored = await authoring.createTest(input, signal);
          if (!connectionCurrent()) {throw new TagWriteRejected(linkRecovery(authored));}
          return authored;
        },
        insertTag: async (key) => {
          const { outcome, refusal, applied } = await withRefusal((onRefused) =>
            this.applyTagInsert(scenario, key, adapter.keyGrammar, { sourceCurrent, ownsConnection: connectionCurrent, onRefused }));
          if (outcome === "rejected") {
            merge(key);
            throw new TagWriteRejected(`${key} was created, but ${applied ? `${refusal} Link the scenario to ${key} from the picker if its tag is missing.`
              : `${REJECTED_WRITE}. Add ${buildTestTag(adapter.keyGrammar, key)} to the scenario by hand, or link it to ${key} from the picker.`}`);
          }
        },
        merge,
      });
    } catch (error) {
      failure = errMsg(error);
      const ambiguity = remoteOutcomeUnknown(error);
      if (ambiguity) {
        vscode.window.showWarningMessage(`The create outcome is unknown. ${ambiguity.recoveryMessage}`);
        return;
      }
      this.logger.error("Create test from scenario failed", { error: errMsg(error) });
      vscode.window.showErrorMessage(
        authored !== undefined && !connectionCurrent()
          ? linkRecovery(authored)
          : error instanceof TagWriteRejected
          ? error.message
          : authored !== undefined
            ? `The ${providerLabel} test ${authored.key ?? authored.issueId ?? "with unreadable key and id"} was created, but linking the scenario failed: ${failure}`
            : `Could not create the ${providerLabel} test: ${failure}`
      );
    } finally {
      if (authored !== undefined && connectionCurrent()) {
        await associateCreatedTests(adapter, targets, [authored], project, this.logger, this.deps.workspaceTrust);
      }
      const warnings = providerWarnings(authored?.warnings ?? []);
      if (warnings.count > 0) {
        this.logger.warn(`${providerLabel} returned warnings creating a test`, {
          scenario: scenario.name,
          ...(authored?.key !== undefined ? { key: authored.key } : {}),
          warnings: warnings.detail,
          warningsOmitted: warnings.omitted,
        });
      }
      if (connectionCurrent()) {
        this.deps.scheduleProjectSync(project, authored === undefined ? createDiagnostics(authored, failure) : undefined);
      }
    }
  }

  public mergeCreatedKey(key: string): void {
    this.merge(this.deps.activeAdapter(), key);
  }

  // Best-effort and background to the create flow, but activity-tracked so its later project sync
  // cannot run concurrently with this targeted metadata commit.
  private merge(adapter: TraceabilityAdapter | undefined, key: string): void {
    const remoteSearch = adapter?.remoteSearch;
    if (remoteSearch === undefined) {return;}
    this.deps.trackReconciliation(async () => {
      try {
        await remoteSearch.mergeKeys([key]);
      } catch (error) {
        this.logger.warn("Xray metadata merge for a newly created test failed", {
          error: errMsg(error),
        });
      }
    });
  }

  private async resolveProjectForCreate(): Promise<string | undefined> {
    const configured = this.deps.config.xrayDefaultProjectKey.trim().toUpperCase();
    if (configured !== "") {return configured;}
    const input = await vscode.window.showInputBox({
      prompt: "Project key for the new test",
      placeHolder: "e.g. CALC",
      validateInput: (value) => (value.trim() === "" ? "Enter a project key." : undefined),
    });
    return input === undefined ? undefined : input.trim().toUpperCase();
  }

  private async confirmCreateTest(
    project: string,
    site: string,
    scenarioName: string,
    providerLabel: string,
    targets: readonly TestContainerTarget[]
  ): Promise<boolean> {
    const target = projectTarget(site, project);
    const choice = await vscode.window.showWarningMessage(
      `Create a new ${providerLabel} test in ${target} from "${scenarioName}"?${testCreateAssociationConfirmation(targets)}`,
      { modal: true },
      "Create test"
    );
    return choice === "Create test";
  }

  public async applyBoardDrop(dropId: string, key: string): Promise<void> {
    const adapter = this.deps.activeAdapter();
    if (!adapter) {return;}
    const { site, current } = this.captureConnection(adapter);
    await this.applyBoardMutation(
      resolveBoardDrop(this.deps.snapshot(), dropId, key),
      adapter.keyGrammar,
      (ref, resolvedKey, grammar, onRefused) => this.applyTagInsert(ref, resolvedKey, grammar, { ownsConnection: current, onRefused }),
      {
        stale: "That link is out of date because the board changed. Try the drag again.",
        failLog: "Board drag-to-link write failed",
        failToast: (resolvedKey, error) => {
          return current() ? `Could not link ${resolvedKey}: ${error}`
            : `The connection changed while linking ${resolvedKey}${site ? ` from ${site}` : ""}. Check the feature file before linking again.`;
        },
      }
    );
  }

  public async applyBoardUnlink(dropId: string, key: string): Promise<void> {
    const adapter = this.deps.activeAdapter();
    if (!adapter) {return;}
    await this.applyBoardMutation(
      resolveBoardUnlink(this.deps.snapshot(), dropId, key),
      adapter.keyGrammar,
      (ref, resolvedKey, grammar) => this.applyTagRemove(ref, resolvedKey, grammar),
      {
        stale: "That link is out of date because the board changed. Try again.",
        failLog: "Board unlink write failed",
        failToast: (resolvedKey, error) => `Could not unlink ${resolvedKey}: ${error}`,
      }
    );
  }

  private async applyBoardMutation(
    resolved: BoardDropResolution | undefined,
    grammar: KeyGrammar,
    apply: (
      ref: ScenarioRef,
      key: string,
      grammar: KeyGrammar,
      onRefused: (reason: string) => void
    ) => Promise<TagWrite<"inserted" | "removed">>,
    messages: {
      stale: string;
      failLog: string;
      failToast: (key: string, error: string) => string;
    }
  ): Promise<void> {
    if (!resolved) {
      vscode.window.showWarningMessage(messages.stale);
      return;
    }
    try {
      const { outcome, refusal } = await withRefusal((onRefused) => apply(resolved.ref, resolved.key, grammar, onRefused));
      if (outcome === "rejected") {throw new Error(refusal);}
    } catch (error) {
      this.logger.error(messages.failLog, { error: errMsg(error) });
      vscode.window.showErrorMessage(messages.failToast(resolved.key, errMsg(error)));
    }
  }
}
