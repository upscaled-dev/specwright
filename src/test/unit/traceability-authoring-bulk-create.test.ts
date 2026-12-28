import * as fs from "node:fs";
import { describe, it, expect, vi, afterEach } from "vitest";
import * as vscode from "vscode";
import { AuthoringCommandDeps, TraceabilityAuthoringCommands } from "../../commands/traceability-authoring-commands";
import { trustedWorkspace } from "./helpers/test-workspace-trust";
import { scenarioDropId } from "../../traceability/board-data";
import {
  AuthoredTest,
  NewTestSpec,
  TestAuthoringCapability,
  TraceabilityAdapter,
} from "../../traceability/contracts";
import type { ScenarioRef } from "../../traceability/scenario-ref";
import { buildTraceabilitySnapshot, type TraceabilitySnapshot } from "../../traceability/traceability-model";
import { InMemoryTraceabilityAdapter } from "../../traceability/in-memory-adapter";
import { FeatureParser } from "../../parsers/feature-parser";
import { Logger } from "../../utils/logger";
import { editableDocument, EditEntry } from "./helpers/workspace-edit";
import { RemoteOutcomeUnknownError } from "../../core/workspace-trust";
import { createXrayAdapterFactory } from "../../xray/xray-adapter-factory";
import { TraceabilityAdapterRegistry } from "../../traceability/adapter-registry";
import { memento } from "./helpers/command-manager-harness";
import { connected, configWith, mapCredentialStore } from "./helpers/xray-setup-driver";

const FEATURE = "/ws/a.feature";
const SOURCE = [
  "Feature: F",
  "",
  "Scenario: Log in",
  "  Given a user",
  "",
  "Scenario: Checkout",
  "  Given a cart",
  "",
  "Scenario: Refund",
  "  Given an order",
  "",
  "Scenario: Ship",
  "  Given a parcel",
  "",
].join("\n");

const SECOND = "/ws/b.feature";
const SECOND_SOURCE = [
  "Feature: B",
  "",
  "Scenario: Browse",
  "  Given a catalog",
  "",
  "Scenario: Filter",
  "  Given filters",
  "",
  "Scenario: Sort",
  "  Given sorting",
  "",
].join("\n");

const LOGIN: ScenarioRef = { filePath: FEATURE, line: 3, name: "Log in", kind: "scenario" };
const CHECKOUT: ScenarioRef = { filePath: FEATURE, line: 6, name: "Checkout", kind: "scenario" };
const REFUND: ScenarioRef = { filePath: FEATURE, line: 9, name: "Refund", kind: "scenario" };
const SHIP: ScenarioRef = { filePath: FEATURE, line: 12, name: "Ship", kind: "scenario" };
const BROWSE: ScenarioRef = { filePath: SECOND, line: 3, name: "Browse", kind: "scenario" };
const SORT: ScenarioRef = { filePath: SECOND, line: 9, name: "Sort", kind: "scenario" };

function snapshot(refs: ScenarioRef[] = [LOGIN, CHECKOUT]): TraceabilitySnapshot {
  return {
    links: [],
    untraced: refs.map((scenario) => ({ scenario, reqKeys: [] })),
    orphans: [],
    stale: false,
    completeProjects: ["CALC"],
    errors: [],
  };
}

type Recorded = EditEntry & { uri: { fsPath: string } };

interface FakeWorkspace {
  applied: Recorded[][];
  text(filePath?: string): string;
  edit(text: string, filePath?: string, dirty?: boolean): void;
  // What a formatter makes of the text on every save from here on.
  formatOnSave(format: (text: string) => string): void;
}

// A workspace whose documents actually change: every applied edit is replayed into the file's text, so
// a later write in the same batch reads the lines the earlier one shifted. A path with no entry here is
// a file that no longer exists and refuses to open.
function fakeWorkspace(files: Record<string, string> = { [FEATURE]: SOURCE }): FakeWorkspace {
  const documents = new Map(Object.entries(files).map(([path, text]) => [path, editableDocument(text, path)]));
  const disk = new Map(Object.entries(files));
  vi.spyOn(fs.promises, "readFile").mockImplementation(async (path) => disk.get(String(path)) ?? Promise.reject(new Error(`cannot read ${String(path)}`)));
  let formatted = (text: string): string => text;
  for (const [path, { doc, setText }] of documents) {
    doc.save.mockImplementation(async () => {
      const text = formatted(doc.getText());
      if (text !== doc.getText()) {setText(text);}
      doc.isDirty = false;
      disk.set(path, text);
      return true;
    });
  }
  vi.spyOn(vscode.workspace, "openTextDocument").mockImplementation((uri: unknown) => {
    const filePath = (uri as vscode.Uri).fsPath;
    const editor = documents.get(filePath);
    return editor === undefined
      ? Promise.reject(new Error(`cannot open ${filePath}`))
      : Promise.resolve(editor.doc as unknown as vscode.TextDocument);
  });
  const applied: Recorded[][] = [];
  vi.spyOn(vscode.workspace, "applyEdit").mockImplementation((edit) => {
    const entries = (edit as unknown as { __entries: Recorded[] }).__entries;
    applied.push(entries);
    const filePath = entries[0]!.uri.fsPath;
    return Promise.resolve(documents.get(filePath)!.applyEdit(edit));
  });
  return {
    applied,
    text: (filePath = FEATURE) => documents.get(filePath)?.doc.getText() ?? "",
    edit: (text, filePath = FEATURE, dirty = true) => {
      const { doc, setText } = documents.get(filePath)!;
      setText(text);
      doc.isDirty = dirty;
      if (!dirty) {disk.set(filePath, text);}
    },
    formatOnSave: (format) => {formatted = format;},
  };
}

interface Rig {
  commands: TraceabilityAuthoringCommands;
  specs: NewTestSpec[];
  merged: string[];
  logger: Logger;
  recoveries: Array<{ project: string; diagnostics?: readonly string[] }>;
}

interface RigOptions {
  selected?: string[];
  project?: string | undefined;
  authoring?: boolean;
  credentials?: boolean;
  snapshot?: TraceabilitySnapshot;
  create?: (spec: NewTestSpec) => Promise<AuthoredTest>;
  scheduleProjectSync?: (project: string, diagnostics?: Iterable<string>) => void;
  associations?: Pick<TestAuthoringCapability, "resolveTestContainer" | "addTestsToContainer">;
}

function rig(options: RigOptions = {}): Rig {
  const specs: NewTestSpec[] = [];
  const merged: string[] = [];
  const recoveries: Array<{ project: string; diagnostics?: readonly string[] }> = [];
  const create = options.create ?? (() => Promise.resolve<AuthoredTest>({ key: `CALC-${specs.length}`, warnings: [] }));
  const adapter = {
    label: "Xray",
    keyGrammar: {
      testPrefix: "TEST_", reqPrefix: "REQ_", canonicalizeKey: (key: string) => key.toUpperCase(),
      keyShape: /^[A-Z][A-Z0-9_]*-\d+$/, projectOf: (key: string) => key.replace(/-\d+$/, ""),
    },
    ...(options.authoring === false
      ? {}
      : {
          testAuthoring: {
            ...options.associations,
            createTest: (spec: NewTestSpec) => {
              specs.push(spec);
              return create(spec);
            },
          },
        }),
  } as unknown as TraceabilityAdapter;
  const logger = Logger.create();
  const deps: AuthoringCommandDeps = {
    workspaceTrust: trustedWorkspace(),
    snapshot: () => options.snapshot ?? snapshot(),
    adapter: () => adapter,
    selectedScenarios: () => options.selected ?? [scenarioDropId(LOGIN), scenarioDropId(CHECKOUT)],
    selectedTests: () => [],
    targetProject: () => ("project" in options ? options.project : "CALC"),
    credentialsPresent: () => Promise.resolve(options.credentials !== false),
    siteUrl: () => "https://acme.atlassian.net",
    merge: (key) => merged.push(key),
    recordExecution: () => Promise.resolve(),
    scheduleProjectSync: options.scheduleProjectSync ?? ((project, diagnostics) => recoveries.push({
      project,
      ...(diagnostics !== undefined ? { diagnostics: [...diagnostics] } : {}),
    })),
  };
  return { commands: new TraceabilityAuthoringCommands(logger, deps), specs, merged, logger, recoveries };
}

// The board's create runs on a confirmed batch: accept the modal.
function acceptConfirm(): void {
  vi.spyOn(vscode.window, "showWarningMessage").mockResolvedValue("Create tests" as never);
}

const flush = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

describe("TraceabilityAuthoringCommands.bulkCreateTests", () => {
  afterEach(() => vi.restoreAllMocks());

  it("rechecks for an inherited Rule mapping after confirming bulk creation", async () => {
    const source = ["Feature: Accounts", "@smoke", "Rule: Administrators", "  Scenario: Edit an account"].join("\n");
    const editor = fakeWorkspace({ [FEATURE]: source });
    const parser = FeatureParser.create();
    const grammar = {
      testPrefix: "TEST_", reqPrefix: "REQ_", keyShape: /^[A-Z]+-\d+$/,
      canonicalizeKey: (key: string) => key.toUpperCase(),
    };
    const live = () => buildTraceabilitySnapshot(
      [{ filePath: FEATURE, scenarios: parser.parseFeatureContent(editor.text())!.scenarios }], {}, grammar,
    );
    const inherited = source.replace("@smoke", "@TEST_CALC-17");
    vi.spyOn(vscode.window, "showWarningMessage").mockImplementation(async (message) => {
      if (String(message).startsWith("Create 1 new")) {editor.edit(inherited, FEATURE, false);}
      return "Create tests" as never;
    });
    const error = vi.spyOn(vscode.window, "showErrorMessage");
    const selectedSnapshot = live();
    const { commands, specs } = rig({
      selected: [scenarioDropId(selectedSnapshot.untraced[0]!.scenario)],
      snapshot: selectedSnapshot,
    });

    await commands.bulkCreateTests();

    expect(specs).toEqual([]);
    expect(editor.applied).toEqual([]);
    expect(editor.text()).toBe(inherited);
    expect(live().links.map(({ testKey, scenario }) => [testKey, scenario.name]))
      .toEqual([["CALC-17", "Edit an account"]]);
    expect(error).toHaveBeenCalledWith(expect.stringContaining("inherits test CALC-17"));
  });

  it("points at the board and creates nothing when nothing is selected", async () => {
    const info = vi.spyOn(vscode.window, "showInformationMessage");
    const { commands, specs } = rig({ selected: [] });

    await commands.bulkCreateTests();

    expect(String(info.mock.calls[0]?.[0])).toBe("Select scenarios on the Coverage Board's Mapping tab first.");
    expect(specs).toEqual([]);
  });

  it("makes no remote call when the adapter cannot author tests", async () => {
    const info = vi.spyOn(vscode.window, "showInformationMessage");
    const confirm = vi.spyOn(vscode.window, "showWarningMessage");
    const { commands, specs } = rig({ authoring: false });

    await commands.bulkCreateTests();

    expect(String(info.mock.calls[0]?.[0])).toContain("Connect to your test tracker");
    expect(confirm).not.toHaveBeenCalled();
    expect(specs).toEqual([]);
  });

  it("makes no remote call when no credentials are stored for the site", async () => {
    const info = vi.spyOn(vscode.window, "showInformationMessage");
    const { commands, specs } = rig({ credentials: false });

    await commands.bulkCreateTests();

    expect(String(info.mock.calls[0]?.[0])).toContain("Connect to your test tracker");
    expect(specs).toEqual([]);
  });

  it("asks for a project instead of guessing one under All Projects", async () => {
    const info = vi.spyOn(vscode.window, "showInformationMessage");
    const { commands, specs } = rig({ project: undefined });

    await commands.bulkCreateTests();

    expect(String(info.mock.calls[0]?.[0])).toContain("Pick a project");
    expect(specs).toEqual([]);
  });

  it("creates nothing when the confirmation modal is dismissed", async () => {
    fakeWorkspace();
    vi.spyOn(vscode.window, "showWarningMessage").mockResolvedValue(undefined as never);
    const { commands, specs } = rig();

    await commands.bulkCreateTests();

    expect(specs).toEqual([]);
  });

  it("names the project, the count and the site in the one confirmation modal", async () => {
    fakeWorkspace();
    acceptConfirm();
    const confirm = vi.spyOn(vscode.window, "showWarningMessage");
    const { commands } = rig();

    await commands.bulkCreateTests();

    expect(confirm).toHaveBeenCalledOnce();
    expect(String(confirm.mock.calls[0]?.[0])).toBe(
      "Create 2 new Xray tests in project CALC on https://acme.atlassian.net, one per selected scenario?"
    );
    expect(confirm.mock.calls[0]?.[1]).toMatchObject({ modal: true });
  });

  it("writes each tag at its own scenario's line, bottom-up, so an insert never shifts a later one", async () => {
    const workspace = fakeWorkspace();
    acceptConfirm();
    const info = vi.spyOn(vscode.window, "showInformationMessage");
    const { commands, specs, merged, recoveries } = rig();

    await commands.bulkCreateTests();

    // Bottom-up: Checkout (line 6) is created first, so Log in's line 3 is still line 3 when it lands.
    expect(specs.map((spec) => spec.summary)).toEqual(["Checkout", "Log in"]);
    expect(workspace.applied.map((entries) => entries[0]!.position?.line)).toEqual([5, 2]);
    expect(workspace.text()).toBe(
      [
        "Feature: F",
        "",
        "@TEST_CALC-2",
        "Scenario: Log in",
        "  Given a user",
        "",
        "@TEST_CALC-1",
        "Scenario: Checkout",
        "  Given a cart",
        "",
        "Scenario: Refund",
        "  Given an order",
        "",
        "Scenario: Ship",
        "  Given a parcel",
        "",
      ].join("\n")
    );
    expect(merged).toEqual(["CALC-1", "CALC-2"]);
    expect(recoveries).toEqual([{ project: "CALC" }]);
    expect(String(info.mock.calls.at(-1)?.[0])).toBe("Created 2 Xray tests.");
  });

  it("creates no test for a scenario tagged since the board was painted", async () => {
    const tagged = "Feature: F\n@TEST_CALC-5 @TEST_CALC-7\nScenario: Log in\n  Given a user\n";
    const workspace = fakeWorkspace({ [FEATURE]: tagged });
    acceptConfirm();
    const error = vi.spyOn(vscode.window, "showErrorMessage");
    const { commands, specs } = rig({ selected: [scenarioDropId(LOGIN)] });

    await commands.bulkCreateTests();

    expect(specs).toEqual([]);
    expect(workspace.text()).toBe(tagged);
    expect(error).toHaveBeenCalledExactlyOnceWith(
      `No test was created for some scenarios in ${FEATURE}: the scenario already has these test tags: CALC-5, CALC-7.`
    );
  });

  it("lands all three tags on their own scenarios when the board is checked top-down", async () => {
    const workspace = fakeWorkspace();
    acceptConfirm();
    const { commands } = rig({
      snapshot: snapshot([LOGIN, CHECKOUT, REFUND]),
      selected: [LOGIN, CHECKOUT, REFUND].map(scenarioDropId),
    });

    await commands.bulkCreateTests();

    expect(workspace.text()).toBe(
      [
        "Feature: F",
        "",
        "@TEST_CALC-3",
        "Scenario: Log in",
        "  Given a user",
        "",
        "@TEST_CALC-2",
        "Scenario: Checkout",
        "  Given a cart",
        "",
        "@TEST_CALC-1",
        "Scenario: Refund",
        "  Given an order",
        "",
        "Scenario: Ship",
        "  Given a parcel",
        "",
      ].join("\n")
    );
  });

  it("keeps each file's writes together and bottom-up when the selection interleaves two files", async () => {
    const workspace = fakeWorkspace({ [FEATURE]: SOURCE, [SECOND]: SECOND_SOURCE });
    acceptConfirm();
    const { commands, specs } = rig({
      snapshot: snapshot([CHECKOUT, SHIP, BROWSE, SORT]),
      selected: [BROWSE, SHIP, SORT, CHECKOUT].map(scenarioDropId),
    });

    await commands.bulkCreateTests();

    expect(specs.map((spec) => spec.summary)).toEqual(["Ship", "Checkout", "Sort", "Browse"]);
    expect(workspace.text()).toBe(
      [
        "Feature: F",
        "",
        "Scenario: Log in",
        "  Given a user",
        "",
        "@TEST_CALC-2",
        "Scenario: Checkout",
        "  Given a cart",
        "",
        "Scenario: Refund",
        "  Given an order",
        "",
        "@TEST_CALC-1",
        "Scenario: Ship",
        "  Given a parcel",
        "",
      ].join("\n")
    );
    expect(workspace.text(SECOND)).toBe(
      [
        "Feature: B",
        "",
        "@TEST_CALC-4",
        "Scenario: Browse",
        "  Given a catalog",
        "",
        "Scenario: Filter",
        "  Given filters",
        "",
        "@TEST_CALC-3",
        "Scenario: Sort",
        "  Given sorting",
        "",
      ].join("\n")
    );
  });

  it("creates one test per selected scenario from its own Gherkin slice", async () => {
    fakeWorkspace();
    acceptConfirm();
    const { commands, specs } = rig();

    await commands.bulkCreateTests();

    expect(specs).toEqual([
      { project: "CALC", summary: "Checkout", gherkin: "Scenario: Checkout\n  Given a cart" },
      { project: "CALC", summary: "Log in", gherkin: "Scenario: Log in\n  Given a user" },
    ]);
  });

  it.each([true, false])("creates nothing it could not tag, and tags everything it creates (unsaved edits: %s)", async (dirty) => {
    const workspace = fakeWorkspace({ [FEATURE]: SOURCE, [SECOND]: SECOND_SOURCE });
    const draft = `${SOURCE}  And an unsaved step\n`;
    if (dirty) {workspace.edit(draft);}
    acceptConfirm();
    const warn = vi.spyOn(vscode.window, "showWarningMessage");
    const info = vi.spyOn(vscode.window, "showInformationMessage");
    const error = vi.spyOn(vscode.window, "showErrorMessage");
    const { commands, specs, merged, logger } = rig({
      snapshot: snapshot([LOGIN, CHECKOUT, BROWSE]),
      selected: [LOGIN, CHECKOUT, BROWSE].map(scenarioDropId),
    });
    const logged = vi.spyOn(logger, "warn");

    await commands.bulkCreateTests();

    expect(workspace.text(SECOND)).toContain("@TEST_CALC-");
    if (dirty) {
      expect(specs.map((spec) => spec.summary)).toEqual(["Browse"]);
      expect(merged).toEqual(["CALC-1"]);
      expect(workspace.text()).toBe(draft);
      expect(error).toHaveBeenCalledExactlyOnceWith(
        `No test was created for some scenarios in ${FEATURE}: Save and reopen the feature before trying again.`
      );
      expect(String(warn.mock.calls.at(-1)?.[0])).toBe("Created 1 Xray test, 2 scenarios failed.");
      expect(logged.mock.calls.map(([, data]) => (data as { reason?: string }).reason))
        .toEqual(Array(2).fill("Save and reopen the feature before trying again."));
    } else {
      expect(specs).toHaveLength(3);
      expect(workspace.text()).toContain("@TEST_CALC-2\nScenario: Log in");
      expect(workspace.text()).toContain("@TEST_CALC-1\nScenario: Checkout");
      expect(error).not.toHaveBeenCalled();
      expect(info).toHaveBeenCalledWith("Created 3 Xray tests.");
    }
  });

  it("sends the saved text when unsaved edits at the start are reverted during the confirm", async () => {
    const workspace = fakeWorkspace();
    workspace.edit(SOURCE.replace("Scenario: Log in", "  more text\n  more text\nScenario: Log in"));
    vi.spyOn(vscode.window, "showWarningMessage").mockImplementation(async () => {
      workspace.edit(SOURCE, FEATURE, false);
      return "Create tests" as never;
    });
    const { commands, specs } = rig({ selected: [scenarioDropId(LOGIN)] });

    await commands.bulkCreateTests();

    expect(specs).toEqual([{ project: "CALC", summary: "Log in", gherkin: "Scenario: Log in\n  Given a user" }]);
    expect(workspace.text()).toContain("@TEST_CALC-1\nScenario: Log in");
  });

  it("creates nothing for a file that turns dirty during the confirm, and still tags the clean one", async () => {
    const workspace = fakeWorkspace({ [FEATURE]: SOURCE, [SECOND]: SECOND_SOURCE });
    vi.spyOn(vscode.window, "showWarningMessage").mockImplementation(async () => {
      workspace.edit(`${SECOND_SOURCE}# draft\n`, SECOND);
      return "Create tests" as never;
    });
    const { commands, specs } = rig({
      snapshot: snapshot([LOGIN, CHECKOUT, BROWSE, SORT]),
      selected: [LOGIN, CHECKOUT, BROWSE, SORT].map(scenarioDropId),
    });

    await commands.bulkCreateTests();

    expect(specs.map((spec) => spec.summary)).toEqual(["Checkout", "Log in"]);
    expect(workspace.text().match(/@TEST_/g)).toHaveLength(2);
    expect(workspace.text(SECOND)).toBe(`${SECOND_SOURCE}# draft\n`);
  });

  it("stops creating for a file that turns dirty while its first create is in flight", async () => {
    const workspace = fakeWorkspace();
    acceptConfirm();
    let finish!: (test: AuthoredTest) => void;
    const { commands, specs, merged } = rig({ create: () => new Promise((resolve) => {finish = resolve;}) });

    const running = commands.bulkCreateTests();
    await vi.waitFor(() => expect(specs).toHaveLength(1));
    workspace.edit(`${SOURCE}# draft\n`);
    finish({ key: "CALC-1", warnings: [] });
    await running;

    expect(specs.map((spec) => spec.summary)).toEqual(["Checkout"]);
    expect(merged).toEqual(["CALC-1"]);
    expect(workspace.text()).toBe(`${SOURCE}# draft\n`);
    expect(workspace.applied).toEqual([]);
  });

  it("refuses to tag a scenario whose line no longer holds it, and creates no test for it", async () => {
    const MOVED: ScenarioRef = { filePath: "/ws/b.feature", line: 9, name: "Moved", kind: "scenario" };
    const workspace = fakeWorkspace({
      [FEATURE]: SOURCE,
      "/ws/b.feature": "Feature: B\n\nScenario: Moved\n  Given x\n",
    });
    acceptConfirm();
    const warn = vi.spyOn(vscode.window, "showWarningMessage");
    const { commands, specs, logger } = rig({
      snapshot: snapshot([LOGIN, MOVED]),
      selected: [scenarioDropId(LOGIN), scenarioDropId(MOVED)],
    });
    const logged = vi.spyOn(logger, "warn");

    await commands.bulkCreateTests();

    expect(specs.map((spec) => spec.summary)).toEqual(["Log in"]);
    expect(workspace.text("/ws/b.feature")).toBe("Feature: B\n\nScenario: Moved\n  Given x\n");
    expect(String(warn.mock.calls.at(-1)?.[0])).toBe("Created 1 Xray test, 1 scenario failed.");
    expect(String((logged.mock.calls.at(-1)?.[1] as { reason: string }).reason)).toBe(
      "Feature declaration changed"
    );
  });

  it("carries on when one scenario's feature file is gone, counting it as not attempted", async () => {
    fakeWorkspace();
    acceptConfirm();
    const GONE: ScenarioRef = { filePath: "/ws/gone.feature", line: 3, name: "Gone", kind: "scenario" };
    const warn = vi.spyOn(vscode.window, "showWarningMessage");
    const { commands, specs, logger } = rig({
      snapshot: snapshot([LOGIN, CHECKOUT, GONE]),
      selected: [LOGIN, CHECKOUT, GONE].map(scenarioDropId),
    });
    const logged = vi.spyOn(logger, "warn");

    await commands.bulkCreateTests();

    expect(specs.map((spec) => spec.summary)).toEqual(["Checkout", "Log in"]);
    expect(String(warn.mock.calls.at(-1)?.[0])).toBe("Created 2 Xray tests, 1 not attempted.");
    expect(logged.mock.calls[0]?.[1]).toMatchObject({ scenario: "Gone" });
    // The drop wrote its reason to the log, so the toast carries the route to it.
    expect(warn.mock.calls.at(-1)?.[1]).toBe("Show Output");
  });

  it.each([
    ["one of two selected", [LOGIN, BROWSE], ["Browse"], "Created 1 Xray test, 1 not attempted."],
    ["the only one selected", [LOGIN], [], "That selection is out of date because the board changed. Pick the scenarios again."],
  ])("creates nothing for a file with unsaved edits that cannot be read from disk (%s)", async (_name, refs, sent, summary) => {
    const workspace = fakeWorkspace({ [FEATURE]: SOURCE, [SECOND]: SECOND_SOURCE });
    workspace.edit(`${SOURCE}# draft\n`);
    vi.mocked(fs.promises.readFile).mockRejectedValue(new Error("cannot read the file"));
    acceptConfirm();
    const warn = vi.mocked(vscode.window.showWarningMessage);
    const error = vi.spyOn(vscode.window, "showErrorMessage");
    const { commands, specs, logger } = rig({ snapshot: snapshot(refs), selected: refs.map(scenarioDropId) });
    const logged = vi.spyOn(logger, "warn");

    await commands.bulkCreateTests();

    expect(specs.map((spec) => spec.summary)).toEqual(sent);
    expect(workspace.text()).toBe(`${SOURCE}# draft\n`);
    expect(warn.mock.calls.at(-1)?.[0]).toBe(summary);
    expect(error).not.toHaveBeenCalled();
    expect(logged.mock.calls).toEqual([
      ["A selected scenario's feature file could not be read", { scenario: "Log in", error: "cannot read the file" }],
    ]);
  });

  it("counts a selection the board has moved on from as not attempted, not as a smaller batch", async () => {
    fakeWorkspace();
    acceptConfirm();
    const warn = vi.spyOn(vscode.window, "showWarningMessage");
    const { commands, specs } = rig({
      snapshot: snapshot([LOGIN]),
      selected: [LOGIN, CHECKOUT].map(scenarioDropId),
    });

    await commands.bulkCreateTests();

    expect(specs.map((spec) => spec.summary)).toEqual(["Log in"]);
    expect(String(warn.mock.calls.at(-1)?.[0])).toBe("Created 1 Xray test, 1 not attempted.");
  });

  it("runs one batch at a time, so a second click cannot double-create the same selection", async () => {
    fakeWorkspace();
    acceptConfirm();
    let release!: () => void;
    const { commands, specs } = rig({
      selected: [scenarioDropId(LOGIN)],
      create: () =>
        new Promise<AuthoredTest>((resolve) => {
          release = () => resolve({ key: "CALC-1", warnings: [] });
        }),
    });

    const first = commands.bulkCreateTests();
    await flush();
    const second = commands.bulkCreateTests();
    await flush();
    expect(specs).toHaveLength(1);

    release();
    await Promise.all([first, second]);

    expect(specs).toHaveLength(1);
  });

  it("releases the bulk guard before an optional warning summary settles", async () => {
    const workspace = fakeWorkspace();
    const never = new Promise<never>(() => undefined);
    const warning = "Project CALC may require administrator reindexing";
    const toast = vi.spyOn(vscode.window, "showWarningMessage").mockImplementation((_message, options) => (
      (options as { modal?: boolean } | undefined)?.modal
        ? Promise.resolve("Create tests" as never)
        : never
    ));
    const { commands, specs, logger, recoveries } = rig({
      selected: [scenarioDropId(LOGIN)],
      create: () => Promise.resolve({ key: `CALC-${specs.length}`, warnings: [warning] }),
    });
    const logged = vi.spyOn(logger, "warn");

    await commands.bulkCreateTests();
    workspace.edit(SOURCE, FEATURE, false);
    await commands.bulkCreateTests();

    expect(specs).toHaveLength(2);
    const summaries = toast.mock.calls.filter((call) => !(call[1] as { modal?: boolean } | undefined)?.modal);
    expect(String(summaries[0]?.[0])).toBe("Created 1 Xray test, 1 provider warning on 1 remote create.");
    expect(String(summaries[0]?.[0])).not.toContain(warning);
    expect(logged).toHaveBeenCalledWith(
      "Xray returned warnings creating a test",
      expect.objectContaining({ scenario: "Log in", key: "CALC-1", warnings: warning })
    );
    expect(recoveries).toHaveLength(2);
    expect(recoveries[0]).toEqual({ project: "CALC" });
  });

  it("reports a refused tag write as a failure while retaining its provider warning", async () => {
    fakeWorkspace();
    acceptConfirm();
    vi.spyOn(vscode.workspace, "applyEdit").mockResolvedValue(false);
    const warn = vi.spyOn(vscode.window, "showWarningMessage");
    const warning = "Project CALC may require administrator reindexing";
    const { commands, logger, recoveries } = rig({
      selected: [scenarioDropId(LOGIN)],
      create: () => Promise.resolve({ key: "CALC-1", warnings: [warning] }),
    });
    const logged = vi.spyOn(logger, "warn");

    await commands.bulkCreateTests();

    expect(String(warn.mock.calls.at(-1)?.[0])).toBe(
      "Created 1 Xray test, 0 scenarios linked, 1 scenario failed, 1 provider warning on 1 remote create."
    );
    expect(warn.mock.calls.at(-1)?.[1]).toBe("Show Output");
    expect(logged.mock.calls[0]?.[1]).toMatchObject({ scenario: "Log in" });
    expect(String((logged.mock.calls[0]?.[1] as { reason: string }).reason)).toContain("CALC-1 was created");
    expect(logged).toHaveBeenCalledWith(
      "Xray returned warnings creating a test",
      expect.objectContaining({ scenario: "Log in", key: "CALC-1", warnings: warning })
    );
    expect(recoveries).toEqual([{ project: "CALC" }]);
  });

  it("logs provider warnings from a keyless create without counting it as fully created", async () => {
    fakeWorkspace();
    acceptConfirm();
    const warning = "Project CALC may require administrator reindexing";
    const warn = vi.spyOn(vscode.window, "showWarningMessage");
    const { commands, logger } = rig({
      selected: [scenarioDropId(LOGIN)],
      create: () => Promise.resolve({ issueId: "9000", warnings: [warning] }),
    });
    const logged = vi.spyOn(logger, "warn");

    await commands.bulkCreateTests();

    expect(String(warn.mock.calls.at(-1)?.[0])).toBe(
      "Created 1 Xray test, 0 scenarios linked, 1 scenario failed, 1 provider warning on 1 remote create."
    );
    expect(logged).toHaveBeenCalledWith(
      "Xray returned warnings creating a test",
      expect.not.objectContaining({ key: expect.anything() })
    );
  });

  it("coalesces multiple successful creates into one unconditional project sync request", async () => {
    fakeWorkspace();
    acceptConfirm();
    let calls = 0;
    const { commands, recoveries } = rig({
      create: () => Promise.resolve({
        key: `CALC-${++calls}`,
        warnings: [`Project CALC reindex diagnostic ${calls}`],
      }),
    });

    await commands.bulkCreateTests();

    expect(recoveries).toEqual([{ project: "CALC" }]);
  });

  it("does not inspect recovery diagnostics once any remote create is confirmed", async () => {
    fakeWorkspace();
    acceptConfirm();
    const warnings = new Proxy(["ordinary warning"], {
      get: (target, property, receiver) => {
        if (property === Symbol.iterator || property === "map" || property === "flatMap") {
          return (): never => {
            throw new Error("warning collection was enumerated");
          };
        }
        return Reflect.get(target, property, receiver) as unknown;
      },
    });
    let calls = 0;
    const unconditional: boolean[] = [];
    const { commands } = rig({
      create: () => {
        calls += 1;
        return calls === 1
          ? Promise.resolve({ key: "CALC-1", warnings })
          : Promise.reject(new Error("Project CALC needs reindexing"));
      },
      scheduleProjectSync: (_project, diagnostics) => unconditional.push(diagnostics === undefined),
    });

    await commands.bulkCreateTests();

    expect(unconditional).toEqual([true]);
  });

  it("does not quarantine authoring after a reindex-like provider error", async () => {
    fakeWorkspace();
    acceptConfirm();
    let calls = 0;
    const { commands, specs, recoveries } = rig({
      selected: [scenarioDropId(LOGIN)],
      create: () => {
        calls += 1;
        return calls === 1
          ? Promise.reject(new Error("Project CALC must be reindexed"))
          : Promise.resolve({ key: "CALC-2", warnings: [] });
      },
    });

    await commands.bulkCreateTests();
    await commands.bulkCreateTests();

    expect(specs).toHaveLength(2);
    expect(recoveries[0]?.diagnostics).toContain("Project CALC must be reindexed");
  });

  it("reports the created ones alongside the failed ones when a create rejects", async () => {
    fakeWorkspace();
    acceptConfirm();
    let calls = 0;
    const warn = vi.spyOn(vscode.window, "showWarningMessage");
    const { commands } = rig({
      create: () => {
        calls += 1;
        return calls === 1 ? Promise.resolve<AuthoredTest>({ key: "CALC-1", warnings: [] }) : Promise.reject(new Error("offline"));
      },
    });

    await commands.bulkCreateTests();

    expect(String(warn.mock.calls.at(-1)?.[0])).toBe("Created 1 Xray test, 1 scenario failed.");
  });

  it("drops a selection the rebuild invalidated instead of creating against a stale slice", async () => {
    fakeWorkspace();
    acceptConfirm();
    const warn = vi.spyOn(vscode.window, "showWarningMessage");
    const { commands, specs } = rig({ snapshot: snapshot([CHECKOUT]), selected: [scenarioDropId(LOGIN)] });

    await commands.bulkCreateTests();

    expect(specs).toEqual([]);
    expect(String(warn.mock.calls[0]?.[0])).toContain("out of date");
  });

  it("counts the scenarios a cancellation never reached, so a stopped batch never reads as a whole one", async () => {
    const editor = fakeWorkspace();
    acceptConfirm();
    const dispose = vi.fn();
    let cancel = (): void => {};
    vi.spyOn(vscode.window, "withProgress").mockImplementation((_options, task) =>
      (task as (p: unknown, t: unknown) => Thenable<unknown>)(
        { report: () => {} },
        {
          isCancellationRequested: false,
          onCancellationRequested: (cb: () => void) => {
            cancel = cb;
            return { dispose };
          },
        }
      )
    );
    const warn = vi.spyOn(vscode.window, "showWarningMessage");
    let calls = 0;
    const { commands, specs } = rig({
      snapshot: snapshot([LOGIN, CHECKOUT, REFUND, SHIP]),
      selected: [LOGIN, CHECKOUT, REFUND, SHIP].map(scenarioDropId),
      create: () => {
        calls += 1;
        if (calls === 2) {
          cancel();
        }
        return Promise.resolve<AuthoredTest>({ key: `CALC-${calls}`, warnings: [] });
      },
    });

    await commands.bulkCreateTests();

    expect(specs.map(({ summary }) => summary)).toEqual(["Ship", "Refund"]);
    expect(editor.text()).toBe(SOURCE.replace("Scenario: Ship", "@TEST_CALC-1\nScenario: Ship")
      .replace("Scenario: Refund", "@TEST_CALC-2\nScenario: Refund"));
    expect(dispose).toHaveBeenCalledOnce();
    expect(String(warn.mock.calls.at(-1)?.[0])).toBe("Created 2 Xray tests, 2 not attempted.");
    // Nothing failed, so nothing was logged: offering the output channel would send the user nowhere.
    expect(warn.mock.calls.at(-1)?.[1]).toBeUndefined();
  });

  it("maps the progress cancellation to the abort signal, so a cancelled batch creates nothing", async () => {
    fakeWorkspace();
    acceptConfirm();
    vi.spyOn(vscode.window, "withProgress").mockImplementation((_options, task) =>
      (task as (p: unknown, t: unknown) => Thenable<unknown>)(
        { report: () => {} },
        { isCancellationRequested: true, onCancellationRequested: (cb: () => void) => { cb(); return { dispose: () => {} }; } }
      )
    );
    const { commands, specs } = rig();

    await commands.bulkCreateTests();

    expect(specs).toEqual([]);
  });

  function associationSetup(): Pick<TestAuthoringCapability, "resolveTestContainer" | "addTestsToContainer"> {
    vi.spyOn(vscode.window, "showQuickPick").mockImplementation(async (items) => (items as readonly vscode.QuickPickItem[])[3] as never);
    vi.spyOn(vscode.window, "showInputBox").mockResolvedValueOnce("CALC-111" as never).mockResolvedValueOnce("CALC-222" as never);
    return {
      resolveTestContainer: vi.fn(async (kind, key) => ({ kind, key, issueId: `${kind}-id` })),
      addTestsToContainer: vi.fn(async (_kind, _id, ids) => ({ addedTests: [...ids] })),
    };
  }

  it.each(["picker cancelled", "second input cancelled", "invalid project", "invalid key", "wrong type", "missing target", "lookup failed", "lookup cancelled", "confirmation cancelled"])(
    "creates and associates nothing when setup cannot complete: %s", async (failure) => {
      const workspace = fakeWorkspace();
      acceptConfirm();
      const associations = associationSetup();
      if (failure === "picker cancelled") {vi.mocked(vscode.window.showQuickPick).mockResolvedValue(undefined);}
      if (failure === "second input cancelled") {
        vi.mocked(vscode.window.showInputBox).mockReset().mockResolvedValueOnce("CALC-111").mockResolvedValueOnce(undefined);
      }
      if (failure === "invalid project") {vi.mocked(vscode.window.showInputBox).mockReset().mockResolvedValue("OTHER-111");}
      if (failure === "invalid key") {vi.mocked(vscode.window.showInputBox).mockReset().mockResolvedValue("not a key");}
      if (failure === "wrong type") {vi.mocked(associations.resolveTestContainer!).mockResolvedValue({ kind: "test-plan", key: "CALC-111", issueId: "bad" });}
      if (failure === "missing target") {vi.mocked(associations.resolveTestContainer!).mockResolvedValue(undefined);}
      if (failure === "lookup failed") {vi.mocked(associations.resolveTestContainer!).mockRejectedValue(new Error("lookup unavailable"));}
      if (failure === "lookup cancelled") {
        vi.spyOn(vscode.window, "withProgress").mockImplementation((_options, task) => task(
          { report: () => {} }, { isCancellationRequested: true, onCancellationRequested: () => ({ dispose: () => {} }) }
        ));
      }
      if (failure === "confirmation cancelled") {vi.mocked(vscode.window.showWarningMessage).mockResolvedValue(undefined);}
      const { commands, specs } = rig({ associations });
      await commands.bulkCreateTests();
      expect(specs).toEqual([]);
      expect(workspace.applied).toEqual([]);
      expect(associations.addTestsToContainer).not.toHaveBeenCalled();
    }
  );

  it.each([0, 2])("takes untitled scenarios out before it asks or reads anything (%s titled beside them)", async (titled) => {
    const untitled = ["Scenario:", "Example:", "Scenario Outline:"]
      .map((keyword) => `${keyword}\n  Given <x>\n${keyword.includes("Outline") ? "  Examples:\n    | x |\n    | 1 |\n" : ""}`);
    const source = ["Feature: F\n", ...untitled, ...["Scenario: One\n  Given a\n", "Scenario: Two\n  Given b\n"].slice(0, titled)].join("\n");
    const workspace = fakeWorkspace({ [FEATURE]: source });
    const parsed = buildTraceabilitySnapshot(
      [{ filePath: FEATURE, scenarios: FeatureParser.create().parseFeatureContent(source)!.scenarios }],
      {}, new InMemoryTraceabilityAdapter().keyGrammar
    );
    acceptConfirm();
    const warn = vi.mocked(vscode.window.showWarningMessage);
    const error = vi.spyOn(vscode.window, "showErrorMessage");
    const associations = associationSetup();
    const { commands, specs, logger } = rig({
      associations, snapshot: parsed, selected: parsed.untraced.map((item) => scenarioDropId(item.scenario)),
    });
    const logged = vi.spyOn(logger, "warn");
    const reason = "Give the scenario a title before creating a test from it.";

    await commands.bulkCreateTests();

    expect(parsed.untraced).toHaveLength(3 + titled);
    if (titled === 0) {
      expect(error).toHaveBeenCalledExactlyOnceWith(`No test was created. ${reason}`);
      expect(vscode.window.showQuickPick).not.toHaveBeenCalled();
      expect(vscode.window.showInputBox).not.toHaveBeenCalled();
      expect(warn).not.toHaveBeenCalled();
      expect(associations.resolveTestContainer).not.toHaveBeenCalled();
      expect(specs).toEqual([]);
      expect(workspace.text()).toBe(source);
      return;
    }
    expect(String(warn.mock.calls[0]?.[0])).toContain("Create 2 new Xray tests");
    expect(specs.map((spec) => spec.summary)).toEqual(["Two", "One"]);
    expect(workspace.text()).toBe(source
      .replace("Scenario: One", "@TEST_CALC-2\nScenario: One").replace("Scenario: Two", "@TEST_CALC-1\nScenario: Two"));
    expect(warn.mock.calls.map(([message]) => message)).toContain(`Created 2 Xray tests, 3 scenarios failed. 3 have no title. ${reason}`);
    expect(error).not.toHaveBeenCalled();
    expect(logged.mock.calls.map(([, data]) => (data as { reason?: string }).reason)).toEqual([reason, reason, reason]);
  });

  it("names the created key missing its returned id and associates only the other created test", async () => {
    const workspace = fakeWorkspace();
    acceptConfirm();
    const associations = associationSetup();
    let created = 0;
    const warning = vi.spyOn(vscode.window, "showWarningMessage");
    const { commands, specs } = rig({ associations, create: async () => {
      created++;
      return { key: `CALC-${created}`, ...(created === 1 ? { issueId: "returned-1" } : {}), warnings: [] };
    } });
    await commands.bulkCreateTests();
    expect(specs).toHaveLength(2);
    expect(workspace.text()).toContain("@TEST_CALC-1");
    expect(workspace.text()).toContain("@TEST_CALC-2");
    expect(associations.addTestsToContainer).toHaveBeenNthCalledWith(1, "test-set", "test-set-id", ["returned-1"], expect.any(AbortSignal));
    expect(associations.addTestsToContainer).toHaveBeenNthCalledWith(2, "test-plan", "test-plan-id", ["returned-1"], expect.any(AbortSignal));
    expect(warning).toHaveBeenCalledWith(expect.stringContaining("No returned issue id for CALC-2"));
  });

  it("keeps a remotely created test available for association when its local tag edit is rejected", async () => {
    fakeWorkspace();
    vi.mocked(vscode.workspace.applyEdit).mockResolvedValue(false);
    acceptConfirm();
    const associations = associationSetup();
    const warning = vi.spyOn(vscode.window, "showWarningMessage");
    const { commands, specs } = rig({ associations, selected: [scenarioDropId(LOGIN)], create: async () => ({ key: "CALC-9", issueId: "returned-9", warnings: [] }) });
    await commands.bulkCreateTests();
    expect(specs).toHaveLength(1);
    expect(associations.addTestsToContainer).toHaveBeenCalledTimes(2);
    expect(warning).toHaveBeenCalledWith("Created 1 Xray test, 0 scenarios linked, 1 scenario failed.", "Show Output");
  });

  it("keeps created tests and tags while stopping later associations after an unknown outcome", async () => {
    const workspace = fakeWorkspace();
    acceptConfirm();
    const associations = associationSetup();
    vi.mocked(associations.addTestsToContainer!).mockRejectedValue(new RemoteOutcomeUnknownError("Adding tests", "op-1"));
    const warning = vi.spyOn(vscode.window, "showWarningMessage");
    const { commands, specs } = rig({ associations, create: async () => ({ key: "CALC-9", issueId: "returned-9", warnings: [] }) });
    await commands.bulkCreateTests();
    expect(specs).toHaveLength(2);
    expect(workspace.applied).toHaveLength(2);
    expect(associations.addTestsToContainer).toHaveBeenCalledOnce();
    expect(warning).toHaveBeenCalledWith(expect.stringContaining("Created tests remain: CALC-9, CALC-9. The outcome of adding tests to Test Set CALC-111 is unknown"));
    expect(warning).toHaveBeenCalledWith(expect.stringContaining("Association not attempted for Test Plan CALC-222"));
  });

  it("preserves the partial create report and reconciliation when progress cleanup fails", async () => {
    const editor = fakeWorkspace();
    acceptConfirm();
    const dispose = vi.fn(() => {throw new Error("private host data");});
    vi.spyOn(vscode.window, "withProgress").mockImplementation((_options, task) => task(
      { report: () => {} },
      { isCancellationRequested: false, onCancellationRequested: () => ({ dispose }) }
    ));
    const ambiguity = new RemoteOutcomeUnknownError("Creating a test", "RIV-91");
    const create = vi.fn(async (spec: NewTestSpec) => {
      if (spec.summary === "Checkout") {return { key: "CALC-72", warnings: [] };}
      throw ambiguity;
    });
    const { commands, specs, recoveries, logger } = rig({ create });
    const warning = vi.spyOn(vscode.window, "showWarningMessage");
    const logWarning = vi.spyOn(logger, "warn");

    await commands.bulkCreateTests();

    expect(specs.map(({ summary }) => summary)).toEqual(["Checkout", "Log in"]);
    expect(editor.text()).toBe(SOURCE.replace("Scenario: Checkout", "@TEST_CALC-72\nScenario: Checkout"));
    expect(recoveries).toEqual([{ project: "CALC" }]);
    expect(warning).toHaveBeenCalledWith(expect.stringContaining(
      `Confirmed creation of 1 Xray test. The create outcome is unknown for “Log in”. ${ambiguity.recoveryMessage}`
    ));
    expect(dispose).toHaveBeenCalledOnce();
    expect(logWarning.mock.calls).toEqual([["Could not dispose the progress cancellation listener."]]);
  });

  // The real client and adapter boundary, with only the network replaced.
  async function rateLimitedAfter(
    accepted: number,
    options: RigOptions = {},
    refused: () => Response = () => new Response("slow down", { status: 429, headers: { "Retry-After": "30" } })
  ) {
    const site = "acme.atlassian.net";
    const { store: credentials } = mapCredentialStore();
    await credentials.setCredentials(site, "client", "secret");
    const registry = new TraceabilityAdapterRegistry();
    registry.register(createXrayAdapterFactory(credentials, () => Promise.resolve(connected(site)), memento(),
      { createStepResolver: () => () => undefined, workspaceRootFor: () => undefined }, trustedWorkspace()));
    const live = (await registry.activate("xray", { config: configWith({ "xray.siteUrl": site }), logger: Logger.create() }))!;
    let writes = 0;
    vi.stubGlobal("fetch", async (url: string) => {
      if (url.endsWith("/authenticate")) {return Response.json("test.jwt.token");}
      writes += 1;
      return writes > accepted ? refused()
        : Response.json({ data: { createTest: { test: { issueId: "45678", jira: { key: "CALC-9" } }, warnings: [] } } });
    });
    const refs = [LOGIN, CHECKOUT, REFUND];
    const { commands } = rig({
      snapshot: snapshot(refs), selected: refs.map(scenarioDropId),
      ...(options.associations ? { associations: {
        ...options.associations, addTestsToContainer: live.testAuthoring!.addTestsToContainer!.bind(live.testAuthoring),
      } } : {}),
      create: (spec) => live.testAuthoring!.createTest(spec),
    });
    try {
      await commands.bulkCreateTests();
    } finally {
      vi.unstubAllGlobals();
      await live.dispose?.();
      credentials.dispose();
    }
    return writes;
  }

  it("stops at the first rate-limited create, shows the wait, and leaves the rest not attempted", async () => {
    const workspace = fakeWorkspace();
    acceptConfirm();
    const warning = vi.spyOn(vscode.window, "showWarningMessage");
    expect(await rateLimitedAfter(0)).toBe(1);
    expect(workspace.applied).toEqual([]);
    expect(warning).toHaveBeenLastCalledWith(
      "Created 0 Xray tests, 1 scenario failed, 2 not attempted. Xray refused the write because of rate limiting (HTTP 429): try again in 1 minute.",
      "Show Output");
  });

  it("shows the wait in the bulk summary when Xray's 429 response stream fails", async () => {
    const workspace = fakeWorkspace();
    acceptConfirm();
    const warning = vi.spyOn(vscode.window, "showWarningMessage");
    expect(await rateLimitedAfter(0, {}, () => new Response(new ReadableStream({
      pull(body) {body.error(new Error("Xray closed the response stream"));},
    }), { status: 429, headers: { "Retry-After": "127" } }))).toBe(1);
    expect(workspace.applied).toEqual([]);
    expect(warning).toHaveBeenLastCalledWith(
      "Created 0 Xray tests, 1 scenario failed, 2 not attempted. Xray refused the write because of rate limiting (HTTP 429): try again in 3 minutes.",
      "Show Output");
  });

  it("shows an unknown outcome when a readable 429 also returns a create receipt", async () => {
    const workspace = fakeWorkspace();
    acceptConfirm();
    const warning = vi.spyOn(vscode.window, "showWarningMessage");
    expect(await rateLimitedAfter(0, {}, () => Response.json({
      data: { createTest: { test: { issueId: "45678", jira: { key: "CALC-9" } } } },
    }, { status: 429, headers: { "Retry-After": "127" } }))).toBe(1);
    expect(workspace.applied).toEqual([]);
    expect(warning).toHaveBeenLastCalledWith(expect.stringMatching(
      /Confirmed creation of 0 Xray tests, 2 not attempted\. The create outcome is unknown.*result data for CALC-9 \(issue id 45678\) with HTTP 429/
    ));
  });

  it("keeps the test created before a rate limit and sends no membership request", async () => {
    const workspace = fakeWorkspace();
    acceptConfirm();
    const associations = associationSetup();
    const warning = vi.spyOn(vscode.window, "showWarningMessage");
    expect(await rateLimitedAfter(1, { associations })).toBe(2);
    expect(workspace.text()).toContain("@TEST_CALC-9\nScenario: Refund");
    const summary = String(warning.mock.calls.at(-1)?.[0]);
    expect(summary).toContain("Created 1 Xray test, 1 scenario failed, 1 not attempted. Xray refused the write");
    expect(summary).toContain("Association not attempted for Test Set CALC-111 and Test Plan CALC-222.");
  });

  it("sends no Test Plan request after the Test Set request is rate limited", async () => {
    fakeWorkspace();
    acceptConfirm();
    const associations = associationSetup();
    const error = vi.spyOn(vscode.window, "showErrorMessage");
    const warning = vi.spyOn(vscode.window, "showWarningMessage");
    expect(await rateLimitedAfter(3, { associations })).toBe(4);
    expect(String(error.mock.calls.at(-1)?.[0])).toMatch(/Could not add tests to Test Set CALC-111: .*rate limiting \(HTTP 429\): try again in 1 minute\./);
    expect(warning).toHaveBeenLastCalledWith(expect.stringContaining("Association not attempted for Test Plan CALC-222."));
  });

  it("keeps the first created test and tag while cancellation prevents all membership writes", async () => {
    const workspace = fakeWorkspace();
    acceptConfirm();
    const associations = associationSetup();
    let cancel = (): void => {};
    vi.spyOn(vscode.window, "withProgress").mockImplementation((_options, task) => task(
      { report: () => {} }, {
        isCancellationRequested: false,
        onCancellationRequested: (callback) => {cancel = () => callback(undefined); return { dispose: () => {} };},
      }
    ));
    const warning = vi.spyOn(vscode.window, "showWarningMessage");
    const { commands, specs } = rig({ associations, create: async () => {
      cancel();
      return { key: "CALC-9", issueId: "returned-9", warnings: [] };
    } });
    await commands.bulkCreateTests();
    expect(specs).toHaveLength(1);
    expect(workspace.text()).toContain("@TEST_CALC-9");
    expect(associations.addTestsToContainer).not.toHaveBeenCalled();
    expect(warning).toHaveBeenCalledWith("Created 1 Xray test, 1 not attempted.");
    expect(warning).toHaveBeenCalledWith(expect.stringContaining("Association not attempted for Test Set CALC-111 and Test Plan CALC-222"));
  });

  describe.each([["LF", "\n"], ["CRLF", "\r\n"]])("when the feature file changes under the batch (%s)", (_name, eol) => {
    const inEol = (text: string): string => text.replaceAll("\n", eol);
    const collapseBlankLines = (text: string): string => text.replaceAll(/\n{3,}/g, "\n\n");
    const scenarioText = (name: string, step: string): string => `Scenario: ${name}\n  Given ${step}\n`;
    const [A1, A2, B] = [scenarioText("A", "s1"), scenarioText("A", "s2"), scenarioText("B", "s3")];

    // Picks scenarios by their place in the file, as the board lists them, and creates tests from them. `between`
    // runs before the second create, once the first item has settled, and `during` while a create is in flight.
    async function createFrom(source: string, picked: readonly number[], change: {
      format?: (text: string) => string;
      between?: (text: string) => string;
      during?: (text: string) => string;
      start?: (workspace: FakeWorkspace) => void;
      confirmed?: (workspace: FakeWorkspace) => void;
    }) {
      const workspace = fakeWorkspace({ [FEATURE]: inEol(source) });
      const onText = (rewrite: (text: string) => string) => (text: string): string => inEol(rewrite(text.replaceAll("\r\n", "\n")));
      if (change.format) {workspace.formatOnSave(onText(change.format));}
      const board = buildTraceabilitySnapshot(
        [{ filePath: FEATURE, scenarios: FeatureParser.create().parseFeatureContent(inEol(source))!.scenarios }],
        {}, new InMemoryTraceabilityAdapter().keyGrammar
      );
      const summary = vi.spyOn(vscode.window, "showWarningMessage").mockImplementation(async (_message, options) => {
        if (!(options as { modal?: boolean } | undefined)?.modal) {return undefined;}
        change.confirmed?.(workspace);
        return "Create tests" as never;
      });
      const info = vi.spyOn(vscode.window, "showInformationMessage");
      const error = vi.spyOn(vscode.window, "showErrorMessage");
      vi.spyOn(vscode.window, "withProgress").mockImplementation((_options, task) => task(
        { report: ({ message }: { message?: string }) => {
          if (change.between && message?.startsWith("2/")) {workspace.edit(onText(change.between)(workspace.text()), FEATURE, false);}
        } },
        { isCancellationRequested: false, onCancellationRequested: () => ({ dispose: () => {} }) }
      ));
      const { commands, specs, logger } = rig({
        snapshot: board, selected: picked.map((index) => scenarioDropId(board.untraced[index]!.scenario)),
        create: async () => {
          if (change.during) {workspace.edit(onText(change.during)(workspace.text()), FEATURE, false);}
          return { key: `CALC-${specs.length}`, warnings: [] };
        },
      });
      const logged = vi.spyOn(logger, "warn");
      change.start?.(workspace);

      await commands.bulkCreateTests();

      return {
        sent: specs.map(({ gherkin }) => `${gherkin}\n`),
        text: workspace.text(),
        summary: String((info.mock.calls.at(-1) ?? summary.mock.calls.at(-1))?.[0]),
        errors: error.mock.calls.map(([message]) => message),
        reasons: logged.mock.calls.map(([, data]) => (data as { reason?: string }).reason),
      };
    }

    it("sends and tags the selected scenario when a save puts a namesake on its line", async () => {
      const result = await createFrom(`Feature: F\n\n\n\n${A1}${A2}${B}`, [0, 2], { format: collapseBlankLines });

      expect(result.sent).toEqual([B, A1]);
      expect(result.text).toBe(inEol(`Feature: F\n\n@TEST_CALC-2\n${A1}${A2}@TEST_CALC-1\n${B}`));
      expect(result.summary).toBe("Created 2 Xray tests.");
    });

    it("creates every selected scenario that a save only moved", async () => {
      const outline = "Scenario Outline: Checkout\n  Given <x>\n  Examples:\n    | x |\n    | 1 |\n";
      const [first, second, third] = [scenarioText("Log in", "a"), outline, scenarioText("Refund", "c")];
      const result = await createFrom(`Feature: F\n\n\n\n${first}\n\n\n${second}\n${third}`, [0, 1, 2], { format: collapseBlankLines });

      expect(result.sent).toEqual([third, second, first]);
      expect(result.text).toBe(inEol(`Feature: F\n\n@TEST_CALC-3\n${first}\n@TEST_CALC-2\n${second}\n@TEST_CALC-1\n${third}`));
      expect(result.errors).toEqual([]);
      expect(result.summary).toBe("Created 3 Xray tests.");
    });

    it.each([
      ["removes", ""],
      ["renames", scenarioText("Pay", "b")],
      ["rewrites the steps of", scenarioText("Checkout", "b2")],
    ])("creates no test for a selected scenario that a save %s, and carries on", async (_change, replacement) => {
      const [first, second, third] = [scenarioText("Log in", "a"), scenarioText("Checkout", "b"), scenarioText("Refund", "c")];
      const result = await createFrom(`Feature: F\n${first}${second}${third}`, [0, 1, 2], { format: (text) => text.replace(second, replacement) });

      expect(result.sent).toEqual([third, first]);
      expect(result.text).toBe(inEol(`Feature: F\n@TEST_CALC-2\n${first}${replacement}@TEST_CALC-1\n${third}`));
      expect(result.errors).toEqual([`No test was created for some scenarios in ${FEATURE}: Feature declaration changed`]);
      expect(result.reasons).toEqual(["Feature declaration changed"]);
      expect(result.summary).toBe("Created 2 Xray tests, 1 scenario failed.");
    });

    it("tells two selected namesakes apart after a save moves them", async () => {
      const result = await createFrom(`Feature: F\n\n\n\n${A1}${A2}${B}`, [0, 1, 2], { format: collapseBlankLines });

      expect(result.sent).toEqual([B, A2, A1]);
      expect(result.text).toBe(inEol(`Feature: F\n\n@TEST_CALC-3\n${A1}@TEST_CALC-2\n${A2}@TEST_CALC-1\n${B}`));
      expect(result.summary).toBe("Created 3 Xray tests.");
    });

    it.each([
      ["first", 0, `@smoke @TEST_CALC-2\n${A1}@slow\n${A1}`],
      ["second", 1, `@smoke\n${A1}@slow @TEST_CALC-2\n${A1}`],
    ])("tags the selected one of two identical scenarios after a save moves them (%s)", async (_name, picked, tagged) => {
      const result = await createFrom(`Feature: F\n\n\n\n@smoke\n${A1}@slow\n${A1}${B}`, [picked, 2], { format: collapseBlankLines });

      expect(result.sent).toEqual([B, A1]);
      expect(result.text).toBe(inEol(`Feature: F\n\n${tagged}@TEST_CALC-1\n${B}`));
      expect(result.summary).toBe("Created 2 Xray tests.");
    });

    it("creates no test for one of two identical scenarios once a save leaves only one", async () => {
      const result = await createFrom(`Feature: F\n${A1}${A1}${B}`, [0, 2], { format: (text) => text.replace(A1, "") });

      expect(result.sent).toEqual([B]);
      expect(result.text).toBe(inEol(`Feature: F\n${A1}@TEST_CALC-1\n${B}`));
      expect(result.reasons).toEqual(["Feature declaration changed"]);
    });

    it.each([
      ["moves the selected scenario", (text: string) => text.replace(A1, `${A2}${A1}`), [B, A1], `${A2}@TEST_CALC-2\n${A1}`],
      ["rewrites the selected scenario", (text: string) => text.replace(A1, A2), [B], A2],
    ])("reads the file again after an outside edit between two creates %s", async (_name, between, sent, scenarios) => {
      const result = await createFrom(`Feature: F\n${A1}${B}`, [0, 1], { between });

      expect(result.sent).toEqual(sent);
      expect(result.text).toBe(inEol(`Feature: F\n${scenarios}@TEST_CALC-1\n${B}`));
      expect(result.reasons).toEqual(sent.length === 2 ? [] : ["Feature declaration changed"]);
    });

    it.each([
      ["puts a namesake on its line", A2],
      ["only moves it", B],
    ])("tags the scenario a test was made from when a save during the create %s", async (_name, below) => {
      // The save that follows the tag moves it once more.
      const format = (text: string): string => text.replace(/\n+/, "\n");
      const result = await createFrom(`Feature: F\n\n\n\n${A1}${below}`, [0], { during: collapseBlankLines, format });

      expect(result.sent).toEqual([A1]);
      expect(result.text).toBe(inEol(`Feature: F\n@TEST_CALC-1\n${A1}${below}`));
      expect(result.summary).toBe("Created 1 Xray test.");
    });

    it.each([
      ["removes", ""],
      ["rewrites", scenarioText("A", "s9")],
    ])("leaves the file alone and names the created test when a save during the create %s its scenario", async (_name, replacement) => {
      const result = await createFrom(`Feature: F\n${A1}${A2}`, [0], { during: (text) => text.replace(A1, replacement) });

      expect(result.sent).toEqual([A1]);
      expect(result.text).toBe(inEol(`Feature: F\n${replacement}${A2}`));
      expect(result.reasons).toEqual(["CALC-1 was created, but the feature file edit was not applied: Feature declaration changed"]);
      expect(result.summary).toBe("Created 1 Xray test, 0 scenarios linked, 1 scenario failed.");
    });

    describe.each([
      ["a new line", (text: string) => text.replace(A1, `@TEST_CALC-99\n${A1}`), `@smoke\n@TEST_CALC-99\n${A1}`],
      ["its tag line", (text: string) => text.replace("@smoke", "@smoke @TEST_CALC-99"), `@smoke @TEST_CALC-99\n${A1}`],
    ])("with a test tag added on %s", (_line, addTag, tagged) => {
      const source = `Feature: F\n@smoke\n${A1}${B}`;

      it.each([
        ["during the confirm", { confirmed: (workspace: FakeWorkspace) => workspace.edit(inEol(addTag(source)), FEATURE, false) }],
        ["between two creates", { between: addTag }],
      ])("creates no second test when the tag was added %s", async (_when, change) => {
        const result = await createFrom(source, [0, 1], change);

        expect(result.sent).toEqual([B]);
        expect(result.text).toBe(inEol(`Feature: F\n${tagged}@TEST_CALC-1\n${B}`));
        expect(result.reasons).toEqual(["the scenario already has a test tag: CALC-99."]);
        expect(result.errors).toEqual([`No test was created for some scenarios in ${FEATURE}: the scenario already has a test tag: CALC-99.`]);
        expect(result.summary).toBe("Created 1 Xray test, 1 scenario failed.");
      });

      it("keeps the tag and names both tests when the tag was added during the create", async () => {
        const result = await createFrom(source, [0], { during: addTag });

        expect(result.sent).toEqual([A1]);
        expect(result.text).toBe(inEol(`Feature: F\n${tagged}${B}`));
        expect(result.reasons).toEqual(["CALC-1 was created, but the feature file edit was not applied: the scenario already has a test tag: CALC-99."]);
        expect(result.summary).toBe("Created 1 Xray test, 0 scenarios linked, 1 scenario failed.");
      });
    });

    it("follows the selected scenario when edits left unsaved at the start are saved during the confirm", async () => {
      const source = `Feature: F\n${A1}${B}`;
      const drafted = inEol(source.replace(A1, `${A2}${A1}`));
      const result = await createFrom(source, [0], {
        start: (workspace) => workspace.edit(drafted),
        confirmed: (workspace) => workspace.edit(drafted, FEATURE, false),
      });

      expect(result.sent).toEqual([A1]);
      expect(result.text).toBe(inEol(`Feature: F\n${A2}@TEST_CALC-1\n${A1}${B}`));
    });

    it.each([
      ["adds another test tag", (text: string) => text.replace("@TEST_CALC-1\n", "@TEST_CALC-1 @TEST_CALC-8\n"), "@TEST_CALC-1 @TEST_CALC-8\n",
        "saving the file left the scenario with these test tags, including any on its Feature or Rule: CALC-1, CALC-8. Keep the one you want and remove any others."],
      ["drops the new tag", (text: string) => text.replace("@TEST_CALC-1\n", "\n"), "\n",
        "the file changed while the tag was being updated. Check the scenario's tags."],
    ])("says what the file holds when the save after a create %s", async (_name, format, above, reason) => {
      const result = await createFrom(`Feature: F\n${A1}`, [0], { format });

      expect(result.text).toBe(inEol(`Feature: F\n${above}${A1}`));
      expect(result.reasons).toEqual([`CALC-1 was created, but ${reason}`]);
      expect(result.summary).toBe("Created 1 Xray test, 0 scenarios linked, 1 scenario failed.");
    });
  });
});
