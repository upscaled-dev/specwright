import * as vscode from "vscode";
import { afterEach, describe, expect, it, vi } from "vitest";
import { TraceabilityLinkCommands } from "../../commands/traceability-link-commands";
import { FeatureParser } from "../../parsers/feature-parser";
import type { BoardPanel } from "../../traceability/board-panel";
import type { RemoteMetadataSnapshot, TraceabilityAdapter } from "../../traceability/contracts";
import { LinkSurface } from "../../traceability/link-picker-panel";
import { buildTraceabilitySnapshot } from "../../traceability/traceability-model";
import { Logger } from "../../utils/logger";
import type { LinkClientMessage } from "../../webview/protocol";
import { trustedWorkspace } from "./helpers/test-workspace-trust";
import { stubEditableDocument } from "./helpers/workspace-edit";
import { configWith } from "./helpers/xray-setup-driver";

const RULE = ["Feature: Accounts", "  @TEST_ROLE-17", "  Rule: Administrators"];
const SCENARIO = [...RULE, "    Scenario: Edit an account", "      Given an account"].join("\n");
const OUTLINE = [
  ...RULE, "    Scenario Outline: Edit <name>", "      Given an account for <name>",
  "      @TEST_ROLE-18", "      Examples: Existing", "        | name |", "        | Jan |",
].join("\n");

function rig(source: string) {
  const { doc, apply } = stubEditableDocument(source);
  const grammar = {
    testPrefix: "TEST_", reqPrefix: "REQ_", keyShape: /^ROLE-\d+$/,
    canonicalizeKey: (key: string) => key.toUpperCase(),
  };
  const metadata: RemoteMetadataSnapshot = {
    tests: new Map(["ROLE-17", "ROLE-18"].map((key) => [key, { key, summary: key }])),
    fetchedScopes: [], catalogueProjects: [], verifiedAbsentKeys: [], completeProjects: [], stale: false, errors: [],
  };
  const createTest = vi.fn().mockResolvedValue({ key: "ROLE-18", warnings: [] });
  const adapter: TraceabilityAdapter = {
    id: "xray", label: "Xray", keyGrammar: grammar, browseUrl: () => undefined,
    metadata: { snapshot: () => metadata } as NonNullable<TraceabilityAdapter["metadata"]>,
    testAuthoring: { createTest },
  };
  const parser = FeatureParser.create();
  const snapshot = () => buildTraceabilitySnapshot(
    [{ filePath: doc.uri.fsPath, scenarios: parser.parseFeatureContent(doc.getText())!.scenarios }], {}, grammar, metadata,
  );
  let receive: ((message: LinkClientMessage) => void) | undefined;
  const link = new LinkSurface({
    onMessage: (handler) => {receive = handler;},
    onDidDispose: () => {},
    post: () => {},
    setTabVisible: () => {},
    activate: () => {},
    isDisposed: () => false,
  });
  const commands = new TraceabilityLinkCommands(Logger.create(), {
    config: configWith({ "xray.defaultProjectKey": "ROLE" }),
    fallbackAdapter: () => adapter,
    activeAdapter: () => adapter,
    snapshot,
    board: () => ({ link }) as BoardPanel,
    siteUrl: () => "",
    workspaceTrust: trustedWorkspace(),
    scheduleProjectSync: () => {},
    trackReconciliation: () => {},
  });
  const select = async (id: string): Promise<void> => {
    const pending = commands.linkScenario({ kind: "link", link: snapshot().links[0] });
    receive?.({ type: "search", value: id === "create" ? "" : id });
    receive?.({ type: "confirm", id: id === "create" ? " create" : id });
    await pending;
  };
  return { doc, apply, select, snapshot, createTest };
}

describe("Link Scenario with an inherited Rule test tag", () => {
  afterEach(() => vi.restoreAllMocks());

  it.each(["ROLE-17", "ROLE-18"])("leaves the inherited mapping intact when choosing %s", async (key) => {
    const { doc, apply, select, snapshot } = rig(SCENARIO);
    const info = vi.spyOn(vscode.window, "showInformationMessage");
    const error = vi.spyOn(vscode.window, "showErrorMessage");
    expect(snapshot().links.map((link) => [link.testKey, link.scenario.name])).toEqual([["ROLE-17", "Edit an account"]]);

    await select(key);

    expect(doc.getText()).toBe(SCENARIO);
    expect(apply).not.toHaveBeenCalled();
    expect(snapshot().links.map((link) => [link.testKey, link.scenario.name])).toEqual([["ROLE-17", "Edit an account"]]);
    if (key === "ROLE-17") {
      expect(info).toHaveBeenCalledWith("Scenario already linked to ROLE-17.");
      expect(error).not.toHaveBeenCalled();
    } else {
      expect(error).toHaveBeenCalledWith(expect.stringContaining("inherits test ROLE-17"));
    }
  });

  it("refuses remote creation before confirmation when the Rule already maps a test", async () => {
    const { doc, apply, select, createTest } = rig(SCENARIO);
    const error = vi.spyOn(vscode.window, "showErrorMessage");
    const warning = vi.spyOn(vscode.window, "showWarningMessage").mockResolvedValue("Create test" as never);

    await select("create");

    expect(error).toHaveBeenCalledWith(expect.stringContaining("inherits test ROLE-17"));
    expect(warning).not.toHaveBeenCalled();
    expect(createTest).not.toHaveBeenCalled();
    expect(apply).not.toHaveBeenCalled();
    expect(doc.getText()).toBe(SCENARIO);
  });

  it("remaps an Examples block directly even when its new key matches a Rule tag", async () => {
    const { doc, apply, select, snapshot } = rig(OUTLINE);
    expect(snapshot().links.map(({ testKey, scenario }) => [testKey, scenario.kind, scenario.line]))
      .toEqual([["ROLE-18", "examplesBlock", 7]]);

    await select("ROLE-17");

    expect(apply).toHaveBeenCalledOnce();
    expect(doc.getText()).toBe(OUTLINE.replace("@TEST_ROLE-18", "@TEST_ROLE-17"));
    expect(snapshot().links.map(({ testKey, scenario }) => [testKey, scenario.kind, scenario.line]))
      .toEqual([["ROLE-17", "examplesBlock", 7]]);
  });
});
