/// <reference path="../../webview/client/globals.d.ts" />

import * as fs from "node:fs/promises";
import { promises as hostFs } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { JSDOM } from "jsdom";
import { describe, expect, it, vi } from "vitest";
import * as vscode from "vscode";
import { WorkspaceTrust } from "../../core/workspace-trust";
import { readDefectCases, type DefectCases } from "../../defects/defect-cases";
import { DefectHistory } from "../../defects/defect-history";
import { DefectTracking } from "../../defects/defect-tracking";
import { DefectsPanel } from "../../defects/defects-panel";
import { FeatureParser } from "../../parsers/feature-parser";
import { sourceFileVersion } from "../../traceability/file-version";
import { RunArtifactStore } from "../../traceability/run-artifact-store";
import { Logger } from "../../utils/logger";
import { normalizePathKey, PlaywrightJsonParser } from "../../utils/playwright-json-parser";
import type { ExtensionConfig } from "../../core/extension-config";
import { XrayCredentialStore } from "../../xray/xray-credential-store";
import type { DefectVerification, DefectsHostMessage, TrackedDefect } from "../../webview/defects-protocol";
import { makeConfig, makeExecutor } from "./helpers/test-executor-driver";
import { browserClientCode } from "./helpers/browser-client-bundle.mjs";

function memoryState(): vscode.Memento {
  const entries = new Map<string, unknown>();
  return {
    get: (key: string, fallback?: unknown) => entries.get(key) ?? fallback,
    update: async (key: string, value: unknown) => {entries.set(key, structuredClone(value));},
    keys: () => [...entries.keys()],
  } as vscode.Memento;
}

function mount(
  history: DefectHistory, state: vscode.Memento, root: string, logger: Logger,
  config: ExtensionConfig = makeConfig(), trusted = (): boolean => true,
  readCases?: (signal: AbortSignal) => Promise<DefectCases | undefined>,
) {
  let receive: ((value: unknown) => void) | undefined;
  let dispose: (() => void) | undefined;
  const webview = {
    html: "", asWebviewUri: (uri: vscode.Uri) => uri,
    onDidReceiveMessage: (listener: (value: unknown) => void) => {
      receive = listener;
      return { dispose: () => undefined };
    },
    postMessage: async (value: unknown) => {
      dom.window.dispatchEvent(new dom.window.MessageEvent("message", { data: JSON.parse(JSON.stringify(value)) as unknown }));
      return true;
    },
  };
  const panel = vi.spyOn(vscode.window, "createWebviewPanel").mockReturnValue({
    webview,
    reveal: () => undefined,
    onDidDispose: (listener: () => void) => {dispose = listener; return { dispose: () => undefined };},
    dispose: () => dispose?.(),
  } as unknown as vscode.WebviewPanel);
  const trust = new WorkspaceTrust(trusted);
  const secrets = new Map<string, string>();
  const creds = new XrayCredentialStore({
    get: (key: string) => Promise.resolve(secrets.get(key)),
    store: (key: string, value: string) => {secrets.set(key, value); return Promise.resolve();},
    delete: (key: string) => {secrets.delete(key); return Promise.resolve();},
  } as unknown as vscode.SecretStorage, trust);
  const view = new DefectsPanel({
    globalStorageUri: vscode.Uri.file(root), extensionUri: vscode.Uri.file(root), workspaceState: state,
  } as vscode.ExtensionContext, history, creds, trust, config, logger, readCases);
  view.open();
  const dom = new JSDOM(webview.html, { pretendToBeVisual: true, runScripts: "outside-only" });
  Object.defineProperty(dom.window, "acquireVsCodeApi", { value: () => ({ postMessage: receive }) });
  dom.window.HTMLDialogElement.prototype.showModal = function (): void {this.open = true;};
  dom.window.HTMLDialogElement.prototype.close = function (): void {this.open = false;};
  dom.window.HTMLMediaElement.prototype.load = function (): void {};
  return {
    dom,
    creds,
    secrets,
    open: (item: unknown) => view.open(item),
    send: (message: unknown) => receive?.(message),
    close: () => dispose?.(),
    dispose: () => {
      dom.window.close();
      const closing = view.dispose();
      creds.dispose();
      panel.mockRestore();
      return closing;
    },
  };
}

async function recordCheckout(history: DefectHistory, index: number): Promise<void> {
  const root = os.tmpdir();
  history.begin(index);
  await history.addShard(index, {
    workingDir: root, command: "playwright test", success: false, exitCode: 1,
    details: [{ featurePath: path.join(root, "checkout.feature"), scenarioName: `Checkout ${index}`, status: "failed" }],
  });
  await history.seal(index, { id: `checkout-${index}`, createdAt: Date.now(), results: [], shards: [], preflight: [],
    selection: { kind: "suite" }, state: "complete" });
}

describe("Defects editor", () => {
  it("selects a readable restored failure and cleans up only unreadable runs after confirmation", async () => {
    const logger = Logger.create();
    const parser = FeatureParser.create(logger);
    const state = memoryState();
    const root = os.tmpdir();
    const capture = new DefectHistory(state, parser);
    await recordCheckout(capture, 1);
    const run = capture.list()[0]!;
    const failure = run.failures[0]!;
    await recordCheckout(capture, 2);
    await capture.editFailure("checkout-2", capture.list()[0]!.failures[0]!.id, (current) => ({
      ...current, report: { kind: "creating", site: "acme.atlassian.net" },
    }));
    const recent = capture.list()[0]!;
    capture.dispose();
    const receipt = { id: "receipt", file: path.join(root, "receipt.log"), version: "old", size: 123 };
    const saved = { ...run, pinned: true, failures: [{ ...failure, draft: { summary: "Card declined", added: [receipt] } }] };
    const unreadable = [
      { ...run, id: "bad/id" },
      ...[
        { id: "bad/id" }, { evidence: [{ id: "receipt" }] }, { evidence: [{ ...receipt, version: 1 }] },
        { draft: { added: {} } }, { draft: { added: [{ ...receipt, size: null }] } }, { draft: { description: {} } },
        { draft: { skipped: {} } }, { report: { kind: "creating", site: "acme.atlassian.net", attached: {} } },
      ].map((change, index) => ({ ...run, id: `invalid-${index}`, failures: [{ ...failure, ...change }] })),
    ];
    const key = "specwright.defects.v1";
    const stored = { runs: [...unreadable, recent, saved] };
    await state.update(key, stored);
    const history = new DefectHistory(state, parser);
    const { dom, dispose, open } = mount(history, state, root, logger);
    const confirm = vi.spyOn(vscode.window, "showWarningMessage").mockResolvedValueOnce(undefined).mockResolvedValue("Remove" as never);
    const write = vi.spyOn(state, "update");
    try {
      dom.window.eval(await browserClientCode("defects"));
      const document = dom.window.document;
      const button = (id: string) => document.querySelector<HTMLButtonElement>(`#${id}`)!;
      const summary = document.querySelector<HTMLInputElement>("#summary")!;
      await vi.waitFor(() => expect(summary.value).toBe("Checkout 2"));
      expect(document.querySelector<HTMLElement>("#check-jira")?.hidden).toBe(false);
      expect(document.querySelectorAll("#runs .row")).toHaveLength(2);
      open({ runId: run.id, failureId: failure.id });
      await vi.waitFor(() => expect(summary.value).toBe("Card declined"));
      expect(document.querySelector("#evidence-list")?.textContent).toContain("receipt.log");
      button("manage-runs").click();
      const cleanup = button("remove-unreadable");
      expect(cleanup.hidden).toBe(false);
      cleanup.click();
      await vi.waitFor(() => expect(confirm).toHaveBeenCalledOnce());
      expect(confirm.mock.calls[0]?.[1]).toMatchObject({ modal: true });
      expect(write).not.toHaveBeenCalled();
      write.mockRejectedValueOnce(new Error("Storage full"));
      cleanup.click();
      await vi.waitFor(() => expect(document.querySelector("#status")?.textContent).toContain("Storage full"));
      expect(state.get(key)).toEqual(stored);
      expect(history.hasUnreadableRuns).toBe(true);
      expect(cleanup.hidden).toBe(false);
      cleanup.click();
      await vi.waitFor(() => expect(cleanup.hidden).toBe(true));
      expect(state.get(key)).toEqual({ runs: [recent, saved] });
      expect(summary.value).toBe("Card declined");
    } finally {
      confirm.mockRestore();
      write.mockRestore();
      await dispose();
      history.dispose();
    }
  });

  it("shows the restored Jira account after the second credential deletion fails", async () => {
    const state = memoryState();
    const site = "acme.atlassian.net";
    await state.update("specwright.defects.jiraSite", site);
    const logger = Logger.create();
    const history = new DefectHistory(state, FeatureParser.create(logger));
    const { dom, creds, secrets, dispose } = mount(history, state, os.tmpdir(), logger);
    try {
      await creds.setJiraCredentials(site, "tester@example.com", "demo");
      dom.window.eval(await browserClientCode("defects"));
      const connection = dom.window.document.getElementById("connection")!;
      await vi.waitFor(() => expect(connection.textContent).toContain(site));
      const remove = secrets.delete.bind(secrets);
      vi.spyOn(secrets, "delete").mockImplementation(key => {
        if (key.endsWith(":jiraToken")) {throw new Error("Cannot delete token");}
        return remove(key);
      });
      dom.window.document.getElementById("disconnect")!.click();
      await vi.waitFor(() => expect(dom.window.document.getElementById("status")?.textContent).toContain("Cannot delete token"));
      expect(connection.textContent).toContain(site);
      expect(await creds.getJiraCredentials(site)).toMatchObject({ email: "tester@example.com" });
    } finally {
      await dispose();
      history.dispose();
    }
  });

  it("can record a new failure after cleaning up a history full of unreadable runs", async () => {
    const logger = Logger.create();
    const state = memoryState();
    const key = "specwright.defects.v1";
    const runs = Array.from({ length: 30 }, (_, id) => ({ id, failures: [null] }));
    await state.update(key, { runs });
    const history = new DefectHistory(state, FeatureParser.create(logger));
    await recordCheckout(history, 1);
    expect(state.get(key)).toEqual({ runs, retentionNotice: "full" });
    const { dom, dispose } = mount(history, state, os.tmpdir(), logger);
    const confirm = vi.spyOn(vscode.window, "showWarningMessage").mockResolvedValue("Remove" as never);
    try {
      dom.window.eval(await browserClientCode("defects"));
      const document = dom.window.document;
      const notice = document.querySelector<HTMLElement>("#unreadable-runs")!;
      await vi.waitFor(() => expect(notice.hidden).toBe(false));
      document.querySelector<HTMLButtonElement>("#manage-runs")!.click();
      document.querySelector<HTMLButtonElement>("#remove-unreadable")!.click();
      await vi.waitFor(() => expect(notice.hidden).toBe(true));
      await recordCheckout(history, 2);
      await vi.waitFor(() => expect(document.querySelector<HTMLInputElement>("#summary")?.value).toBe("Checkout 2"));
      expect(state.get(key)).toEqual({ runs: history.list() });
    } finally {
      confirm.mockRestore();
      await dispose();
      history.dispose();
    }
  });

  it("starts new bugs with editable examples and sends the real Markdown report to Jira", async () => {
    const logger = Logger.create();
    const state = memoryState();
    const history = new DefectHistory(state, FeatureParser.create(logger));
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "specwright-defects-markdown-"));
    const example = "## Impact\nExample: Customers cannot complete checkout with a saved card.\n\n";
    const anotherExample = "## Impact\nExample: Checkout fails with 2 items in the cart.\n\n";
    const distinctExample = "## Impact\nExample: Checkout fails with 3 items in the cart.\n\n";
    const diagnostics = "Payment declined\n```\n    at pay (checkout.ts:27:10)";
    const matchingDiagnostic = `Gateway response\n~~~~~~\n${example}${anotherExample}Follow-up diagnostic.`;
    const unsupported = '![receipt](https://example.com/receipt.png) [retry](javascript:alert(1)) <img src="https://example.com/track">';
    const details = PlaywrightJsonParser.create(logger).parse(JSON.stringify({ suites: [{ specs: ["Pay with a discount", "Refund a payment", "Check a matching diagnostic"].map((title) => ({
      file: path.join(root, "checkout.spec.ts"), title,
      tests: [{ results: [{ status: "failed", error: { message: title === "Check a matching diagnostic"
        ? matchingDiagnostic : diagnostics } }] }],
    })) }] }));
    const diagnosticTemplate = "   ```text  \n   {{actual}}  \n  `````  ";
    const template = ["## Reproduce {{scenario}}", "", "2. Apply **SAVE10**", "3. Press *Pay*", "", "- Check `cart.total`",
      "", "## Diagnostic", "", diagnosticTemplate, "", unsupported].join("\n");
    await history.setTemplate(template);
    history.begin(1);
    await history.addShard(1, { workingDir: root, command: "playwright test", success: false, exitCode: 1, details });
    await history.seal(1, { id: "checkout", createdAt: Date.now(), results: [], shards: [], preflight: [],
      selection: { kind: "suite" }, state: "complete" });
    const config = makeConfig();
    const project = vi.spyOn(config, "xrayDefaultProjectKey", "get").mockReturnValue("SHOP");
    await state.update("specwright.defects.jiraSite", "acme.atlassian.net");
    const { dom, creds, dispose } = mount(history, state, root, logger, config);
    let issueNumber = 41;
    const transport = vi.fn(async (_url: string, _init: RequestInit) => Response.json({ key: `SHOP-${++issueNumber}` }, { status: 201 }));
    const clipboard = vi.spyOn(vscode.env.clipboard, "writeText");
    const exportFolder = vi.spyOn(vscode.window, "showOpenDialog").mockResolvedValue([vscode.Uri.file(root)]);
    vi.stubGlobal("fetch", transport);
    try {
      await creds.setJiraCredentials("acme.atlassian.net", "tester@example.com", "test-token");
      dom.window.eval(await browserClientCode("defects"));
      const document = dom.window.document;
      const button = (id: string) => document.querySelector<HTMLButtonElement>(`#${id}`)!;
      const summary = document.querySelector<HTMLInputElement>("#summary")!;
      const description = document.querySelector<HTMLTextAreaElement>("#description")!;
      const setDescription = (text: string): void => {
        description.value = text;
        description.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
      };
      await vi.waitFor(() => expect(summary.value).toBe("Pay with a discount"));
      const impactHint = document.querySelector<HTMLElement>("#description-example-hint")!;
      const fence = "`".repeat(4);
      const generated = template.replace("{{scenario}}", summary.value)
        .replace(diagnosticTemplate, `${fence}text\n${diagnostics}\n${fence}`);
      expect(description.value).toBe(example + generated);
      expect(description.readOnly).toBe(false);
      expect(impactHint.hidden).toBe(false);
      button("link-mode").click();
      expect(description.value).toBe(generated);
      button("new-bug").click();
      expect(description.value).toBe(example + generated);
      setDescription(`QA verified this on staging.\n\n${description.value}`);
      setDescription(`${description.value}\n\nConfirmed with the billing team.`);
      let expectedMarkdown = `QA verified this on staging.\n\n${generated}\n\nConfirmed with the billing team.`;
      await vi.waitFor(() => expect(history.list()[0]?.failures[0]?.draft?.description).toBe(expectedMarkdown));
      expect(description.value).toContain(example);
      const generatedName = "Pay with a discount";
      const nameStart = description.value.indexOf(generatedName);
      description.setSelectionRange(nameStart, nameStart + generatedName.length);
      document.querySelector<HTMLButtonElement>("#description-formatting [data-markdown-format=bold]")?.click();
      expectedMarkdown = expectedMarkdown.replace(`Reproduce ${generatedName}`, `Reproduce **${generatedName}**`);
      await vi.waitFor(() => expect(history.list()[0]?.failures[0]?.draft?.description).toBe(expectedMarkdown));
      button("template").click();
      const templateDialog = document.querySelector<HTMLDialogElement>("#template-dialog")!;
      await vi.waitFor(() => expect(templateDialog.open).toBe(true));
      const templateDisclosure = templateDialog.querySelector("details")!;
      templateDisclosure.querySelector("summary")?.click();
      await vi.waitFor(() => expect(templateDisclosure.querySelector("h2")?.textContent).toBe("Reproduce {{scenario}}"));
      expect(templateDisclosure.querySelector("pre code")?.textContent?.trim()).toBe("{{actual}}");
      const templateText = templateDialog.querySelector("textarea")!;
      templateText.value = "```\n```";
      templateText.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
      expect(templateDisclosure.querySelector("pre code")?.textContent).toBe("");
      templateDialog.close();
      button("preview-view").click();
      const preview = document.querySelector<HTMLElement>("#description-preview")!;
      expect(impactHint.hidden).toBe(true);
      expect(document.querySelector<HTMLElement>("#description-formatting")?.hidden).toBe(true);
      expect(preview.querySelector("h2")?.textContent).toBe("Reproduce Pay with a discount");
      expect(preview.querySelector("h2 strong")?.textContent).toBe(generatedName);
      expect(preview.querySelector("ol")?.start).toBe(2);
      expect(preview.querySelector("ol li strong")?.textContent).toBe("SAVE10");
      expect(preview.querySelector("ol li em")?.textContent).toBe("Pay");
      expect(preview.querySelector("ul li code")?.textContent).toBe("cart.total");
      expect(preview.querySelector("pre code")?.textContent).toBe(diagnostics);
      expect(preview.querySelector("a, img, script, iframe")).toBeNull();
      expect(preview.textContent).toContain(unsupported);
      expect(preview.textContent).not.toContain("Customers cannot complete checkout");
      expect(preview.textContent).toContain("Confirmed with the billing team.");

      dom.window.dispatchEvent(new dom.window.MessageEvent("message", { data: { type: "status", busy: false, text: "Ready" } }));
      button("edit-view").click();
      const descriptionBold = document.querySelector<HTMLButtonElement>("#description-formatting [data-markdown-format=bold]")!;
      expect(descriptionBold.disabled).toBe(false);
      const confirmation = "Confirmed with the billing team.";
      const confirmationStart = description.value.indexOf(confirmation);
      description.setSelectionRange(confirmationStart, confirmationStart + confirmation.length);
      descriptionBold.click();
      expectedMarkdown = expectedMarkdown.replace(confirmation, `**${confirmation}**`);
      await vi.waitFor(() => expect(history.list()[0]?.failures[0]?.draft?.description).toBe(expectedMarkdown));

      const expectedExport = `# Pay with a discount\n\n${expectedMarkdown}\n`;
      button("copy").click();
      await vi.waitFor(() => expect(clipboard).toHaveBeenCalledExactlyOnceWith(expectedExport));
      button("export").click();
      await vi.waitFor(() => expect(document.querySelector("#status")?.textContent).toContain("Exported to"));
      const exported = (await fs.readdir(root)).find((name) => name.startsWith("specwright-defect-"))!;
      expect(await fs.readFile(path.join(root, exported, "defect.md"), "utf8")).toBe(expectedExport);
      await vi.waitFor(() => expect(button("submit").disabled).toBe(false));
      button("submit").click();
      await vi.waitFor(() => expect(document.querySelector("#status")?.textContent).toContain("Created SHOP-42"));
      expect(transport).toHaveBeenCalledOnce();
      const [endpoint, request] = transport.mock.calls[0]!;
      expect([endpoint, request.method]).toEqual(["https://acme.atlassian.net/rest/api/3/issue", "POST"]);
      expect(JSON.parse(String(request.body)) as unknown).toMatchObject({ fields: { summary: summary.value, description: {
        type: "doc", version: 1, content: [
          { type: "paragraph", content: [{ type: "text", text: "QA verified this on staging." }] },
          { type: "heading", attrs: { level: 2 }, content: [
            { type: "text", text: "Reproduce " },
            { type: "text", text: "Pay with a discount", marks: [{ type: "strong" }] },
          ] },
          { type: "orderedList", attrs: { order: 2 }, content: [
            { type: "listItem", content: [{ type: "paragraph", content: [
              { type: "text", text: "Apply " }, { type: "text", text: "SAVE10", marks: [{ type: "strong" }] },
            ] }] },
            { type: "listItem", content: [{ type: "paragraph", content: [
              { type: "text", text: "Press " }, { type: "text", text: "Pay", marks: [{ type: "em" }] },
            ] }] },
          ] },
          { type: "bulletList", content: [{ type: "listItem", content: [{ type: "paragraph", content: [
            { type: "text", text: "Check " }, { type: "text", text: "cart.total", marks: [{ type: "code" }] },
          ] }] }] },
          { type: "heading", attrs: { level: 2 }, content: [{ type: "text", text: "Diagnostic" }] },
          { type: "codeBlock", attrs: { language: "text" }, content: [{ type: "text", text: diagnostics }] },
          { type: "paragraph", content: [
            { type: "text", text: "![receipt](https://example.com/receipt.png)" }, { type: "text", text: " " },
            { type: "text", text: "[retry](javascript:alert(1))" }, { type: "text", text: " " },
            { type: "text", text: '<img src="https://example.com/track">' },
          ] },
          { type: "paragraph", content: [{ type: "text", text: "Confirmed with the billing team.", marks: [{ type: "strong" }] }] },
        ],
      } } });
      expect(description.value).toBe(expectedMarkdown);
      button("next").click();
      await vi.waitFor(() => expect(summary.value).toBe("Refund a payment"));
      button("edit-view").click();
      expect(description.value).toContain(example);
      const original = description.value;
      setDescription(description.value.replace("saved card.", "saved card. Please investigate."));
      expect(impactHint.hidden).toBe(true);
      setDescription(original);
      expect(impactHint.hidden).toBe(false);
      setDescription(description.value.replace("Example: Customers cannot complete checkout with a saved card.", "Refunds stay pending overnight."));
      button("previous").click();
      await vi.waitFor(() => expect(summary.value).toBe("Pay with a discount"));
      button("next").click();
      await vi.waitFor(() => expect(summary.value).toBe("Refund a payment"));
      expect(description.value).toContain("## Impact\nRefunds stay pending overnight.");
      expect(impactHint.hidden).toBe(true);
      setDescription("");
      button("previous").click();
      await vi.waitFor(() => expect(summary.value).toBe("Pay with a discount"));
      button("next").click();
      await vi.waitFor(() => expect(summary.value).toBe("Refund a payment"));
      expect(description.value).toBe("");
      await history.setTemplate("## Log\n\n  ~~~text  \n  {{actual}}\n   ~~~~  \n\n## Environment\nStaging");
      button("next").click();
      await vi.waitFor(() => expect(summary.value).toBe("Check a matching diagnostic"));
      const matchingReport = description.value.slice(distinctExample.length);
      expect(description.value).toBe(distinctExample + matchingReport);
      expect(matchingReport).toContain(`~~~~~~~text\n${matchingDiagnostic}\n~~~~~~~`);
      const notesBefore = "Captured at 09:15.\n\n";
      const notesAfter = "\n\nVerified on a second browser.";
      setDescription(notesBefore + description.value);
      setDescription(description.value + notesAfter);
      button("preview-view").click();
      expect([...preview.querySelectorAll("h2")].map(({ textContent }) => textContent)).toEqual(["Log", "Environment"]);
      expect([...preview.querySelectorAll("pre code")].map(({ textContent }) => textContent)).toEqual([matchingDiagnostic]);
      expect(preview.textContent).toContain("Captured at 09:15.");
      expect(preview.textContent).toContain("Verified on a second browser.");
      const matchingMarkdown = `# Check a matching diagnostic\n\n${notesBefore}${matchingReport}${notesAfter}\n`;
      button("copy").click();
      await vi.waitFor(() => expect(clipboard).toHaveBeenLastCalledWith(matchingMarkdown));

      button("edit-view").click();
      const editedExample = "## Impact\nCustomers are unable to authorize a payment.\n\n";
      setDescription(description.value.replace(distinctExample, editedExample));
      const editedMarkdown = `# Check a matching diagnostic\n\n${notesBefore}${editedExample}${matchingReport}${notesAfter}\n`;
      button("export").click();
      await vi.waitFor(() => expect(document.querySelector("#status")?.textContent).toContain("Exported to"));
      const secondExport = (await fs.readdir(root)).find((name) => name.startsWith("specwright-defect-") && name !== exported)!;
      expect(await fs.readFile(path.join(root, secondExport, "defect.md"), "utf8")).toBe(editedMarkdown);

      setDescription(description.value.replace(editedExample, ""));
      button("preview-view").click();
      expect([...preview.querySelectorAll("pre code")].map(({ textContent }) => textContent)).toEqual([matchingDiagnostic]);
      button("edit-view").click();
      const diagnosticWithoutOriginal = matchingDiagnostic.replace(example, "");
      setDescription(`${notesBefore}${distinctExample}${matchingReport.replace(example, "")}${notesAfter}`);
      expect(impactHint.hidden).toBe(false);
      button("preview-view").click();
      expect([...preview.querySelectorAll("h2")].map(({ textContent }) => textContent)).toEqual(["Log", "Environment"]);
      expect([...preview.querySelectorAll("pre code")].map(({ textContent }) => textContent)).toEqual([diagnosticWithoutOriginal]);
      await vi.waitFor(() => expect(button("submit").disabled).toBe(false));
      button("submit").click();
      await vi.waitFor(() => expect(document.querySelector("#status")?.textContent).toContain("Created SHOP-43"));
      expect(JSON.parse(String(transport.mock.calls[1]?.[1].body)) as unknown).toMatchObject({ fields: { description: {
        type: "doc", content: [
          { type: "paragraph", content: [{ type: "text", text: "Captured at 09:15." }] },
          { type: "heading", content: [{ type: "text", text: "Log" }] },
          { type: "codeBlock", content: [{ type: "text", text: diagnosticWithoutOriginal }] },
          { type: "heading", content: [{ type: "text", text: "Environment" }] },
          { type: "paragraph", content: [{ type: "text", text: "Staging" }] },
          { type: "paragraph", content: [{ type: "text", text: "Verified on a second browser." }] },
        ],
      } } });
      const search = document.querySelector<HTMLInputElement>("#search")!;
      search.value = "no matched runs";
      search.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
      expect(document.querySelector<HTMLElement>("#review-fields")?.hidden).toBe(true);
      expect(button("submit").disabled).toBe(true);
      expect(transport).toHaveBeenCalledTimes(2);
      expect(history.list()[0]?.failures).toHaveLength(3);
    } finally {
      vi.unstubAllGlobals();
      clipboard.mockRestore();
      exportFolder.mockRestore();
      project.mockRestore();
      await dispose();
      history.dispose();
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("blocks copying a stale draft after a failed save and retries the unsaved edit", async () => {
    const logger = Logger.create();
    const state = memoryState();
    const history = new DefectHistory(state, FeatureParser.create(logger));
    const root = os.tmpdir();
    history.begin(1);
    await history.addShard(1, {
      workingDir: root, command: "playwright test", success: false, exitCode: 1,
      details: ["Checkout failed", "Refund failed"].map((scenarioName) => ({
        featurePath: path.join(root, "checkout.feature"), scenarioName, status: "failed" as const,
      })),
    });
    await history.seal(1, { id: "checkout", createdAt: Date.now(), results: [], shards: [], preflight: [],
      selection: { kind: "suite" }, state: "complete" });
    const { dom, dispose, close } = mount(history, state, root, logger);
    const clipboard = vi.spyOn(vscode.env.clipboard, "writeText");
    const update = vi.spyOn(state, "update").mockRejectedValueOnce(new Error("Storage unavailable"));
    try {
      let detail: DefectsHostMessage | undefined;
      dom.window.addEventListener("message", (event: MessageEvent<DefectsHostMessage>) => {
        if (event.data.type === "detail") {detail = event.data;}
      });
      dom.window.eval(await browserClientCode("defects"));
      const document = dom.window.document;
      const summary = document.querySelector<HTMLInputElement>("#summary")!;
      const copy = document.querySelector<HTMLButtonElement>("#copy")!;
      await vi.waitFor(() => expect(summary.value).toBe("Checkout failed"));
      summary.value = "Updated checkout draft";
      summary.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
      dom.window.dispatchEvent(new dom.window.MessageEvent("message", { data: detail }));
      expect(summary.value).toBe("Updated checkout draft");
      copy.click();
      await vi.waitFor(() => expect(update).toHaveBeenCalledOnce());
      await vi.waitFor(() => expect(document.querySelector("#status")?.textContent).toContain("save"));
      expect(clipboard).not.toHaveBeenCalled();
      expect(summary.value).toBe("Updated checkout draft");
      update.mockRejectedValueOnce(new Error("Storage unavailable")).mockRejectedValueOnce(new Error("Storage unavailable"));
      document.querySelector<HTMLButtonElement>("#next")?.click();
      await vi.waitFor(() => expect(summary.value).toBe("Refund failed"));
      expect(history.list()[0]?.failures[0]?.draft).toBeUndefined();
      document.querySelector<HTMLButtonElement>("#previous")?.click();
      await vi.waitFor(() => expect(summary.value).toBe("Updated checkout draft"));
      expect(history.list()[0]?.failures[0]?.draft).toBeUndefined();
      copy.click();
      await vi.waitFor(() => expect(clipboard).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("Updated checkout draft")));
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      update.mockClear();
      for (const text of ["A", "AB", "ABC"]) {
        summary.value = text;
        summary.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
        await vi.advanceTimersByTimeAsync(50);
      }
      expect(update).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(250);
      expect(update).toHaveBeenCalledOnce();
      expect(history.list()[0]?.failures[0]?.draft?.summary).toBe("ABC");
      summary.value = "Closed immediately";
      summary.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
      const saved = new Promise<void>((resolve) => {
        const subscription = history.onDidChange(() => {subscription.dispose(); resolve();});
      });
      close();
      await saved;
      expect(history.list()[0]?.failures[0]?.draft?.summary).toBe("Closed immediately");
    } finally {
      vi.useRealTimers();
      clipboard.mockRestore();
      update.mockRestore();
      await dispose();
      history.dispose();
    }
  });

  it("flushes the newest edit on close while an earlier write and queued copy finish", async () => {
    const logger = Logger.create();
    const state = memoryState();
    const history = new DefectHistory(state, FeatureParser.create(logger));
    const root = os.tmpdir();
    for (let index = 1; index <= 30; index += 1) {await recordCheckout(history, index);}
    const { dom, dispose, close } = mount(history, state, root, logger);
    const clipboard = vi.spyOn(vscode.env.clipboard, "writeText");
    const original = state.update.bind(state);
    let started!: () => void;
    let release!: () => void;
    const firstWrite = new Promise<void>((resolve) => {started = resolve;});
    const finishWrite = new Promise<void>((resolve) => {release = resolve;});
    const update = vi.spyOn(state, "update");
    try {
      dom.window.eval(await browserClientCode("defects"));
      const document = dom.window.document;
      const summary = document.querySelector<HTMLInputElement>("#summary")!;
      const copy = document.querySelector<HTMLButtonElement>("#copy")!;
      await vi.waitFor(() => expect(summary.value).toBe("Checkout 30"));
      const oldestRun = [...document.querySelectorAll<HTMLButtonElement>("#runs .row")].at(-1)!;
      oldestRun.click();
      await vi.waitFor(() => expect(summary.value).toBe("Checkout 1"));
      summary.value = "Unsaved oldest draft";
      summary.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
      await recordCheckout(history, 31);
      expect(history.list().some(({ id }) => id === "checkout-1")).toBe(true);
      expect(history.list().some(({ id }) => id === "checkout-2")).toBe(false);
      expect(history.list().at(-1)?.failures[0]?.draft).toBeUndefined();
      update.mockImplementationOnce(async (key, value) => {
        started();
        await finishWrite;
        await original(key, value);
      });
      copy.click();
      await firstWrite;
      summary.value = "Keep the last edit";
      summary.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
      copy.click();
      close();
      release();
      await dispose();
      expect(history.list().at(-1)?.failures[0]?.draft?.summary).toBe("Keep the last edit");
      expect(clipboard).not.toHaveBeenCalled();
    } finally {
      release();
      clipboard.mockRestore();
      update.mockRestore();
      await dispose();
      history.dispose();
    }
  });

  it.each([
    { title: "site cancelled", inputs: [undefined] },
    { title: "invalid site", inputs: ["outside.example"] },
    { title: "email cancelled", inputs: ["acme.atlassian.net", undefined] },
    { title: "token cancelled", inputs: ["acme.atlassian.net", "tester@example.com", undefined] },
    { title: "saved account cancelled", inputs: ["acme.atlassian.net"], saved: true },
  ])("cancels Jira setup before network traffic when $title", async ({ inputs, saved }) => {
    const logger = Logger.create();
    const state = memoryState();
    const history = new DefectHistory(state, FeatureParser.create(logger));
    const { dom, creds, dispose } = mount(history, state, os.tmpdir(), logger);
    const prompts = vi.spyOn(vscode.window, "showInputBox");
    for (const input of inputs) {prompts.mockResolvedValueOnce(input);}
    const picker = vi.spyOn(vscode.window, "showQuickPick").mockResolvedValue(undefined);
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    try {
      if (saved) {await creds.setJiraCredentials("acme.atlassian.net", "tester@example.com", "token");}
      dom.window.eval(await browserClientCode("defects"));
      const button = dom.window.document.querySelector<HTMLButtonElement>("#connection")!;
      button.click();
      await vi.waitFor(() => expect(prompts).toHaveBeenCalledTimes(inputs.length));
      await vi.waitFor(() => expect(button.disabled).toBe(false));
      expect(button.textContent).toBe("Connect Jira Cloud");
      expect(fetch).not.toHaveBeenCalled();
      if (saved) {expect(picker).toHaveBeenCalledOnce();}
    } finally {
      vi.unstubAllGlobals();
      prompts.mockRestore();
      picker.mockRestore();
      dispose();
      history.dispose();
    }
  });

  it("keeps a restricted workspace offline and handles missing preview and export files without exposing other paths", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "specwright-defects-file-client-"));
    const logger = Logger.create();
    const state = memoryState();
    const history = new DefectHistory(state, FeatureParser.create(logger));
    const featurePath = path.join(root, "checkout.feature");
    const video = path.join(root, "session.webm");
    const archive = path.join(root, "trace.zip");
    await fs.writeFile(video, Buffer.concat([Buffer.from([26, 69, 223, 163]), Buffer.alloc(2000)]));
    await fs.writeFile(archive, Buffer.alloc(1100000));
    let allowed = false;
    const refresh = vi.spyOn(vscode.workspace, "onDidGrantWorkspaceTrust");
    const choose = vi.spyOn(vscode.window, "showOpenDialog").mockResolvedValueOnce(undefined)
      .mockResolvedValueOnce([vscode.Uri.file(video), vscode.Uri.file(archive)])
      .mockResolvedValueOnce(undefined)
      .mockImplementationOnce(async () => {
        await Promise.all([fs.writeFile(video, "replaced"), fs.unlink(archive)]);
        return [vscode.Uri.file(root)];
      });
    const { dom, open, dispose, send } = mount(history, state, root, logger, makeConfig(), () => allowed);
    try {
      const yesterday = new Date();
      yesterday.setDate(yesterday.getDate() - 1);
      for (const index of [1, 2]) {
        history.begin(index);
        await history.addShard(index, {
          workingDir: root, command: "playwright test", success: false, exitCode: 1,
          details: [{ featurePath, scenarioName: `Checkout retry ${index}`, status: "failed" }],
        });
        await history.seal(index, {
          id: `run-${index}`, createdAt: yesterday.getTime(), results: [], shards: [], preflight: [],
          state: "complete", selection: { kind: "suite" },
        });
      }
      const [run] = history.list();
      const target = { runId: run!.id, failureId: run!.failures[0]!.id };
      send({ type: "select", ...target });
      dom.window.eval(await browserClientCode("defects"));
      const document = dom.window.document;
      const click = (id: string): void => {document.querySelector<HTMLButtonElement>(`#${id}`)?.click();};
      const text = (id: string): string | null => document.getElementById(id)?.textContent ?? null;
      const findFile = (name: string) => [...document.querySelectorAll<HTMLButtonElement>("#evidence-list button")]
        .find((button) => button.textContent === name);
      await vi.waitFor(() => expect(text("context")).toContain("Checkout retry 2"));
      expect(text("runs")).toContain("Yesterday");
      expect(document.querySelector<HTMLButtonElement>("#connection")?.disabled).toBe(true);
      expect(document.querySelector<HTMLButtonElement>("#add")?.disabled).toBe(true);
      send({ type: "add", ...target });
      await vi.waitFor(() => expect(text("status")).toContain("Trust this workspace"));
      expect(choose).not.toHaveBeenCalled();

      allowed = true;
      refresh.mock.calls[0]?.[0]();
      await vi.waitFor(() => expect(document.querySelector<HTMLButtonElement>("#add")?.disabled).toBe(false));
      open({ uri: vscode.Uri.file(path.join(root, "unrecorded.feature")), range: new vscode.Range(7, 0, 7, 0) });
      await vi.waitFor(() => expect(text("status")).toBe("No recorded failures for this test."));
      send({ type: "removeRuns", runIds: ["unavailable"] });
      send({ type: "copy", runId: "unavailable", failureId: target.failureId });
      send({ type: "toggle", ...target, evidenceId: "unavailable" });
      send({ type: "preview", ...target, evidenceId: "unavailable" });
      click("source");
      click("add");
      await vi.waitFor(() => expect(choose).toHaveBeenCalledOnce());
      click("add");
      await vi.waitFor(() => expect(text("evidence-total")).toContain("MB"));
      findFile("session.webm")?.click();
      await vi.waitFor(() => expect(document.querySelector<HTMLVideoElement>("#video")?.src).toMatch(/^data:video\/webm;base64,/));
      findFile("trace.zip")?.click();
      await vi.waitFor(() => expect(text("preview-message")).toBe("No preview is available for this file."));
      expect(document.querySelector<HTMLVideoElement>("#video")?.hidden).toBe(true);
      const include = document.querySelector<HTMLInputElement>('[aria-label="Include trace.zip"]')!;
      include.focus();
      include.click();
      await vi.waitFor(() => expect(text("evidence-total")).toBe("1 selected · 2 KB"));
      document.querySelector<HTMLInputElement>('[aria-label="Include trace.zip"]')?.click();
      await vi.waitFor(() => expect(text("evidence-total")).toContain("2 selected"));
      click("export");
      await vi.waitFor(() => expect(choose).toHaveBeenCalledTimes(3));
      await vi.waitFor(() => expect(text("status")).toBe(""));
      await vi.waitFor(() => expect(document.querySelector<HTMLButtonElement>("#export")?.disabled).toBe(false));
      click("export");
      await vi.waitFor(() => expect(text("status")).toContain("Some files are unavailable or changed since capture."));
      const directory = (await fs.readdir(root)).find((name) => name.startsWith("specwright-defect-"))!;
      expect(await fs.readdir(path.join(root, directory))).toEqual(["defect.md"]);
      expect(text("evidence-list")).toContain("Unavailable");
    } finally {
      refresh.mockRestore();
      choose.mockRestore();
      dispose();
      history.dispose();
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("checks the reviewed Jira destination and sends the latest draft for the selected failure", async () => {
    const logger = Logger.create();
    const state = memoryState();
    const history = new DefectHistory(state, FeatureParser.create(logger));
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "specwright-defects-jira-client-"));
    const file = path.join(root, "checkout.spec.ts");
    const log = path.join(root, "browser.log");
    const trace = path.join(root, "request.json");
    await fs.writeFile(log, "Browser checkout diagnostic");
    await fs.writeFile(trace, '{"response":"declined"}');
    const details = PlaywrightJsonParser.create(logger).parse(JSON.stringify({ suites: [{ specs: ["Pay by card", "Pay by transfer"].map((title) => ({
      file, title, tests: [{ results: [{ status: "failed", error: { message: "The payment was declined" } }] }],
    })) }] }));
    history.begin(1);
    await history.addShard(1, { workingDir: root, command: "playwright test", success: false, exitCode: 1, details });
    await history.seal(1, {
      id: "payments", createdAt: Date.now(), results: [], shards: [], preflight: [],
      state: "complete", selection: { kind: "suite" },
    });
    const config = makeConfig();
    const configuredSite = vi.spyOn(config, "xraySiteUrl", "get").mockReturnValue("acme.atlassian.net");
    let defaultProject = "SHOP";
    const project = vi.spyOn(config, "xrayDefaultProjectKey", "get").mockImplementation(() => defaultProject);
    const { dom, dispose, creds, send } = mount(history, state, root, logger, config);
    const prompts = vi.spyOn(vscode.window, "showInputBox").mockResolvedValueOnce("acme.atlassian.net")
      .mockResolvedValueOnce("test@example.com").mockResolvedValueOnce("test-token")
      .mockResolvedValueOnce("acme.atlassian.net").mockResolvedValueOnce("acme.atlassian.net")
      .mockResolvedValueOnce("updated@example.com").mockResolvedValueOnce("updated-token");
    const picker = vi.spyOn(vscode.window, "showQuickPick").mockResolvedValueOnce("Use saved Jira credentials" as never)
      .mockResolvedValueOnce("Enter a new API token" as never);
    const external = vi.spyOn(vscode.env, "openExternal");
    const files = vi.spyOn(vscode.window, "showOpenDialog").mockResolvedValueOnce([vscode.Uri.file(log), vscode.Uri.file(trace)]);
    const requests: Array<{ path: string; method: string | undefined; body?: unknown }> = [];
    let attachmentReceived!: () => void;
    let respondToAttachment!: () => void;
    const receivedAttachment = new Promise<void>((resolve) => {attachmentReceived = resolve;});
    const attachmentResponse = new Promise<void>((resolve) => {respondToAttachment = resolve;});
    const attachmentBodies: string[] = [];
    let lastDetail: DefectsHostMessage | undefined;
    dom.window.addEventListener("message", (event: MessageEvent<DefectsHostMessage>) => {
      if (event.data.type === "detail") {lastDetail = event.data;}
    });
    const transport = vi.fn(async (url: string, init: RequestInit) => {
      const endpoint = new URL(url);
      expect(init.redirect).toBe("error");
      expect(endpoint.hostname).toBe("acme.atlassian.net");
      const body = typeof init.body === "string" ? JSON.parse(init.body) as unknown : undefined;
      requests.push({ path: endpoint.pathname, method: init.method, body });
      switch (endpoint.pathname) {
        case "/rest/api/3/myself": return Response.json({ accountId: "test-account", displayName: "Test User" });
        case "/rest/api/3/issue": return Response.json({ key: "NEW-1" }, { status: 201 });
        case "/rest/api/3/issue/SHOP-9": return Response.json({ key: "SHOP-9" });
        case "/rest/api/3/attachment/meta": return Response.json({ enabled: true, uploadLimit: 10_000 });
        case "/rest/api/3/issue/NEW-1/attachments": {
          const body = await new Response(init.body).text();
          attachmentBodies.push(body);
          if (attachmentBodies.length === 1) {attachmentReceived(); await attachmentResponse;}
          return body.includes("browser.log") ? new Response(null, { status: 502 })
            : Response.json([{ id: "9", filename: "request.json" }]);
        }
        default: throw new Error(`Unexpected destination ${endpoint.pathname}`);
      }
    });
    vi.stubGlobal("fetch", transport);
    try {
      dom.window.eval(await browserClientCode("defects"));
      const document = dom.window.document;
      const button = (id: string): HTMLButtonElement => document.querySelector<HTMLButtonElement>(`#${id}`)!;
      const field = (id: string): HTMLInputElement => document.querySelector<HTMLInputElement>(`#${id}`)!;
      const set = (id: string, value: string): void => {
        field(id).value = value;
        field(id).dispatchEvent(new dom.window.Event("input", { bubbles: true }));
      };
      const status = (): string | null => document.querySelector("#status")?.textContent ?? null;
      await vi.waitFor(() => expect(field("summary").value).toBe("Pay by card"));
      expect(button("submit").disabled).toBe(true);
      button("connection").click();
      await vi.waitFor(() => expect(status()).toBe("Connected to acme.atlassian.net."));
      expect(button("submit").disabled).toBe(false);
      expect(field("project").value).toBe("SHOP");

      field("project").value = "A".repeat(65);
      button("submit").click();
      expect(status()).toContain("Review the defect details");
      expect(field("summary").disabled).toBe(false);
      field("project").value = "SHOP";

      defaultProject = "NEW";
      button("submit").click();
      await vi.waitFor(() => expect(status()).toContain("The Jira project changed."));
      expect(field("project").value).toBe("NEW");
      await creds.setJiraCredentials("other.atlassian.net", "other@example.com", "other-token");
      await state.update("specwright.defects.jiraSite", "other.atlassian.net");
      button("submit").click();
      await vi.waitFor(() => expect(status()).toContain("The Jira site changed."));
      expect(requests.map(({ path }) => path)).toEqual(["/rest/api/3/myself"]);

      button("connection").click();
      await vi.waitFor(() => expect(status()).toBe("Connected to acme.atlassian.net."));
      const updates = vi.spyOn(state, "update");
      set("summary", "Payment fail");
      set("summary", "Payment failed on checkout");
      set("summary", "Card payment failed");
      button("submit").click();
      await vi.waitFor(() => expect(button("open-issue").textContent).toBe("NEW-1"));
      expect(updates).toHaveBeenCalledTimes(3);
      updates.mockRestore();
      expect(requests.at(-1)?.body).toMatchObject({ fields: { project: { key: "NEW" }, summary: "Card payment failed" } });
      button("open-issue").click();
      await vi.waitFor(() => expect(external.mock.calls[0]?.[0]?.toString()).toBe("https://acme.atlassian.net/browse/NEW-1"));
      button("add").click();
      await vi.waitFor(() => expect(document.querySelector("#evidence-list")?.textContent).toContain("browser.log"));
      expect(button("submit").textContent).toBe("Attach selected");
      const unchecked = vi.spyOn(state, "update").mockRejectedValueOnce(new Error("Cannot persist toggle"));
      document.querySelector<HTMLInputElement>('[aria-label="Include browser.log"]')?.click();
      button("submit").click();
      expect(field("summary").disabled).toBe(true);
      expect(button("template").disabled).toBe(true);
      await receivedAttachment;
      const sendHostMessage = (data: unknown): void => {
        dom.window.dispatchEvent(new dom.window.MessageEvent("message", { data }));
      };
      sendHostMessage({ type: "status", busy: false, text: "Previous action finished" });
      sendHostMessage({ type: "settled", submissionId: 99 });
      sendHostMessage(lastDetail);
      const excluded = document.querySelector<HTMLInputElement>('[aria-label="Include browser.log"]')!;
      const included = document.querySelector<HTMLInputElement>('[aria-label="Include request.json"]')!;
      expect([excluded.disabled, included.disabled, field("description").disabled, field("project").disabled,
        field("priority").disabled, field("issue").disabled, button("add").disabled, button("new-bug").disabled,
        button("link-mode").disabled, button("template").disabled, button("save-template").disabled]).toEqual(new Array(11).fill(true));
      expect(document.querySelector<HTMLButtonElement>("#description-formatting [data-markdown-format=bold]")?.disabled).toBe(true);
      expect(document.querySelector<HTMLButtonElement>("[data-markdown-target=template][data-markdown-format=bold]")?.disabled).toBe(true);
      excluded.click();
      included.click();
      expect(excluded.checked).toBe(false);
      expect(included.checked).toBe(true);
      expect(attachmentBodies[0]).toContain('filename="request.json"');
      expect(attachmentBodies[0]).not.toContain("browser.log");
      respondToAttachment();
      await vi.waitFor(() => expect(document.querySelector("#evidence-list")?.textContent).toContain("Submitted"));
      await vi.waitFor(() => expect(field("summary").disabled).toBe(false));
      expect(document.querySelector<HTMLInputElement>('[aria-label="Include browser.log"]')?.checked).toBe(false);
      expect(requests.filter(({ path }) => path.endsWith("/attachments"))).toHaveLength(1);
      unchecked.mockRestore();
      document.querySelector<HTMLInputElement>('[aria-label="Include browser.log"]')?.click();
      button("submit").click();
      await vi.waitFor(() => expect(status()).toContain("browser.log upload outcome unknown"));
      await vi.waitFor(() => expect(document.querySelector("#evidence-list")?.textContent).toContain("Check Jira"));

      button("next").click();
      await vi.waitFor(() => expect(field("summary").value).toBe("Pay by transfer"));
      const { id: runId, failures } = history.list()[0]!;
      const failureId = failures[1]!.id;
      send({ type: "link", runId, failureId, site: "acme.atlassian.net", issue: "SHOP-2", submissionId: 99, evidenceIds: [] });
      await vi.waitFor(() => expect(status()).toContain("The Jira issue key changed."));
      expect(requests.some(({ path }) => path.endsWith("SHOP-2"))).toBe(false);
      const filter = document.querySelector<HTMLSelectElement>("#failure-status")!;
      filter.value = "Unreported";
      filter.dispatchEvent(new dom.window.Event("change", { bubbles: true }));
      button("link-mode").click();
      set("issue", "SHOP-2");
      button("copy").click();
      await vi.waitFor(() => expect(history.list()[0]?.failures[1]?.draft?.issue).toBe("SHOP-2"));
      const failedSave = vi.spyOn(state, "update").mockRejectedValueOnce(new Error("Cannot persist issue key"));
      set("issue", "SHOP-9");
      button("submit").click();
      await vi.waitFor(() => expect(status()).toContain("Could not save Defects draft"));
      expect(requests.some(({ path }) => path.endsWith("SHOP-2") || path.endsWith("SHOP-9"))).toBe(false);
      failedSave.mockRestore();
      button("submit").click();
      await vi.waitFor(() => expect(status()).toBe("Linked SHOP-9."));
      expect(document.querySelector("#failures")?.textContent).toBe("No failures match these filters.");
      expect(document.querySelector<HTMLElement>("#review-fields")?.hidden).toBe(true);
      filter.value = "all";
      filter.dispatchEvent(new dom.window.Event("change", { bubbles: true }));
      expect(document.querySelector("#failures")?.textContent).toContain("Pay by transfer");
      expect(document.querySelector("#failures")?.textContent).toContain("SHOP-9");
      expect(history.list()[0]?.failures.map((failure) => failure.report?.kind)).toEqual(["created", "linked"]);
      expect(requests.filter(({ path }) => path === "/rest/api/3/issue")).toHaveLength(1);
      button("connection").click();
      await vi.waitFor(() => expect(requests.filter(({ path }) => path.endsWith("/myself"))).toHaveLength(3));
      await vi.waitFor(async () => expect(await creds.getJiraCredentials("acme.atlassian.net")).toEqual({
        email: "updated@example.com", token: "updated-token",
      }));
      const validate = (index: number, value: string): unknown => prompts.mock.calls[index]?.[0]?.validateInput?.(value);
      expect(validate(0, "malicious.example")).toContain("Jira Cloud");
      expect(validate(0, "acme.atlassian.net")).toBeUndefined();
      expect(validate(1, "not an email")).toContain("valid email");
      expect(validate(1, "qa@example.com")).toBeUndefined();
      expect(validate(2, "")).toContain("API token");
      expect(validate(2, "qa-token")).toBeUndefined();

      let copyStarted!: () => void;
      let finishCopy!: () => void;
      const writingClipboard = new Promise<void>((resolve) => {copyStarted = resolve;});
      const finishClipboard = new Promise<void>((resolve) => {finishCopy = resolve;});
      const clipboard = vi.spyOn(vscode.env.clipboard, "writeText").mockImplementationOnce(() => {
        copyStarted();
        return finishClipboard;
      });
      try {
        await vi.waitFor(() => expect(button("copy").disabled).toBe(false));
        button("copy").click();
        await writingClipboard;
        button("export").click();
        expect(field("summary").disabled).toBe(true);
        await history.remove([runId]);
        finishCopy();
        await vi.waitFor(() => expect(field("summary").disabled).toBe(false));
        expect(document.querySelector("#runs")?.textContent).toBe("No runs match these filters.");
        expect(files).toHaveBeenCalledOnce();
      } finally {
        finishCopy();
        clipboard.mockRestore();
      }
    } finally {
      respondToAttachment();
      vi.unstubAllGlobals();
      for (const spy of [prompts, picker, external, files, project, configuredSite]) {spy.mockRestore();}
      await dispose();
      history.dispose();
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("shows concrete outline failures, a final-only screenshot, and independent editable drafts from a recorded run", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "specwright-defects-client-"));
    const filePath = path.join(root, "checkout.feature");
    const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j5kQAAAAASUVORK5CYII=", "base64");
    const first = path.join(root, "retry-one.png");
    const final = path.join(root, "declined.png");
    const flaky = path.join(root, "retry-passed.png");
    const unexpected = path.join(root, "unexpected-pass.png");
    await fs.writeFile(filePath, [
      "Feature: Checkout", "  Scenario Outline: Pay with <card>", "    Given I enter <card>",
      "    When I submit payment", "    Then the confirmation for <card> appears", "    Examples:",
      "      | card |", "      | debit |", "      | credit |", "      | gift |", "      | voucher |",
    ].join("\n"));
    await Promise.all([first, final, flaky, unexpected].map((file) => fs.writeFile(file, png)));
    const attempts = [
      [{ status: "failed", attachments: [{ path: first }] }, {
        status: "failed", error: { message: "The debit payment was declined" }, attachments: [{ path: final }],
        steps: [{ title: "When I submit payment", error: { message: "Declined" } }],
      }],
      [{ status: "timedOut", error: { message: "The credit payment timed out" } }],
      [{ status: "failed", attachments: [{ path: flaky }] }, { status: "passed" }],
      [{ status: "passed", attachments: [{ path: unexpected }] }],
    ];
    const report = JSON.stringify({
      config: { configFile: path.join(root, "playwright.config.ts"), projects: [
        { id: "p1", metadata: { environment: "Staging" } }, { id: "p2", metadata: { environment: "Production" } },
      ] },
      suites: [{ title: "Pay with <card>", specs: attempts.map((results, index) => ({
        title: `Example #${index + 1}`, tests: [{
          projectId: index === 1 ? "p2" : "p1", projectName: index === 1 ? "Firefox" : "Chromium",
          expectedStatus: index === 3 ? "failed" : "passed",
          annotations: [{ type: `${filePath}:${index + 8}` }], results,
        }],
      })) }],
    });
    const logger = Logger.create();
    const state = memoryState();
    const history = new DefectHistory(state, FeatureParser.create(logger));
    const artifacts = new RunArtifactStore(state, logger, history);
    const olderFile = path.join(root, "older.feature");
    history.begin(100);
    await history.addShard(100, {
      workingDir: root, command: "playwright test", success: false, exitCode: 1, workspaceRoot: root,
      details: [{ featurePath: olderFile, scenarioName: "Older failure", status: "failed" }],
    });
    const olderCreatedAt = Date.now() - 48 * 60 * 60 * 1000;
    await history.seal(100, {
      id: "old-run", createdAt: olderCreatedAt, results: [], shards: [], preflight: [],
      state: "complete", selection: { kind: "feature", filePath: olderFile },
    });
    history.begin(101);
    await history.seal(101, {
      id: "passed-run", createdAt: Date.now() - 48 * 60 * 60 * 1000, results: [], shards: [], preflight: [],
      state: "complete", selection: { kind: "folder", folderPath: path.join(root, "Passed tests") },
    });
    const { executor } = makeExecutor(makeConfig({ workingDirectory: root, bddgenCommand: "" }),
      async () => ({ success: false, output: report, error: "", returnCode: 1 }), {
        workspace: { ...vscode.workspace, workspaceFolders: [{ uri: vscode.Uri.file(root), name: "checkout", index: 0 }] },
      });
    const handle = artifacts.beginBatch({ kind: "feature", filePath });
    const sink = executor.registerArtifactSink(handle, artifacts);
    try {
      await executor.runScenarioWithOutput({ filePath, artifactBatch: handle });
      const sealed = artifacts.sealBatch(handle, "complete");
      await history.ready();
      expect(sealed?.results.flatMap(({ evidenceRefs }) => evidenceRefs)).toContain("retry-one.png");

      const { dom, dispose, open } = mount(history, state, root, logger);
      try {
        dom.window.eval(await browserClientCode("defects"));
        const document = dom.window.document;
        const summary = document.querySelector<HTMLInputElement>("#summary")!;
        const description = document.querySelector<HTMLTextAreaElement>("#description")!;
        const click = (id: string): void => {document.querySelector<HTMLButtonElement>(`#${id}`)?.click();};
        const set = (id: string, value: string, type = "change"): void => {
          const control = document.querySelector<HTMLInputElement>(`#${id}`)!;
          control.value = value;
          control.dispatchEvent(new dom.window.Event(type, { bubbles: true }));
        };
        const content = (id: string): string | undefined => document.getElementById(id)?.textContent ?? undefined;
        await vi.waitFor(() => expect(summary.value).toBe("Pay with debit"));
        expect(description.value).toContain("1. Given I enter debit");
        expect(description.value).toContain("the confirmation for debit appears");
        expect(description.value).toContain("The debit payment was declined");
        expect(description.value).toContain("Environment: Staging");
        expect(document.querySelector("#failures")?.textContent).not.toContain("gift");
        expect(document.querySelector("#filters")).toBeNull();
        expect(document.querySelector("#project-filter")).toBeNull();
        expect(document.querySelector("#environment-filter")).toBeNull();
        expect(document.querySelector("#evidence-list")?.textContent).toContain("declined.png");
        expect(document.querySelector("#evidence-list")?.textContent).not.toContain("retry-one.png");
        await vi.waitFor(() => expect(document.querySelector<HTMLImageElement>("#screenshot")?.src).toMatch(/^data:image\/png;base64,/));
        click("enlarge-evidence");
        expect(document.querySelector<HTMLDialogElement>("#image-dialog")?.open).toBe(true);
        expect(document.querySelector<HTMLImageElement>("#enlarged-screenshot")?.alt).toBe("declined.png");
        click("preview-view");
        expect(content("description-preview")).toContain("The debit payment was declined");
        click("edit-view");

        set("failure-status", "Unreported");
        set("summary", "Debit checkout rejects the payment", "input");
        await vi.waitFor(() => expect(content("failures")).toContain("Draft"));
        expect(summary.value).toBe("Debit checkout rejects the payment");
        set("summary", "Debit checkout still rejects the payment", "input");
        set("failure-status", "all");
        click("next");
        await vi.waitFor(() => expect(summary.value).toBe("Pay with credit"));
        expect(description.value).toContain("The credit payment timed out");
        expect(document.querySelector("#evidence-list")?.textContent).not.toContain("declined.png");
        click("next");
        await vi.waitFor(() => expect(summary.value).toBe("Pay with voucher"));
        expect(description.value).toContain("Expected to fail but passed.");
        expect(content("evidence-list")).toContain("unexpected-pass.png");
        click("previous");
        await vi.waitFor(() => expect(summary.value).toBe("Pay with credit"));

        set("description", "Keep this credit draft", "input");
        description.setSelectionRange(10, 16);
        document.querySelector<HTMLButtonElement>("#description-formatting [data-markdown-format=bold]")?.click();
        click("preview-view");
        expect(document.querySelector("#description-preview strong")?.textContent).toBe("credit");
        click("edit-view");
        click("previous");
        await vi.waitFor(() => expect(summary.value).toBe("Debit checkout still rejects the payment"));
        expect(new DefectHistory(state, FeatureParser.create(logger)).list()[0]?.failures[0]?.draft?.summary)
          .toBe("Debit checkout still rejects the payment");
        set("search", "Firefox", "input");
        await vi.waitFor(() => expect(summary.value).toBe("Pay with credit"));
        expect(description.value).toBe("Keep this **credit** draft");
        set("search", "Staging", "input");
        await vi.waitFor(() => expect(summary.value).toBe("Debit checkout still rejects the payment"));
        set("search", "no matching scenario", "input");
        expect(content("runs")).toContain("No runs match");
        const credit = { uri: vscode.Uri.file(filePath), range: new vscode.Range(8, 0, 8, 0) };
        open(credit);
        await vi.waitFor(() => expect(summary.value).toBe("Pay with credit"));
        expect(description.value).toBe("Keep this **credit** draft");
        open({ uri: vscode.Uri.file(filePath), canResolveChildren: true });
        expect(content("failures")).toContain("Pay with debit");
        await vi.waitFor(() => expect(summary.value).toBe("Debit checkout still rejects the payment"));
        open({ uri: vscode.Uri.file(root), canResolveChildren: true, children: new Set([
          { uri: vscode.Uri.file(filePath), canResolveChildren: true, children: new Set([credit]) },
        ]) });
        await vi.waitFor(() => expect(summary.value).toBe("Pay with credit"));
        open({ uri: vscode.Uri.file(root), canResolveChildren: true });
        await vi.waitFor(() => expect(content("status")).toBe("No source location is available for this test."));
        expect(summary.value).toBe("Pay with credit");
        expect(content("runs")).toContain("older.feature");
        set("date-range", "1");
        expect(content("runs")).not.toContain("older.feature");
        set("date-range", "0");
        set("run-status", "passed");
        expect(content("runs")).toContain("Passed tests");
        expect(content("failures")).toContain("No failures");
        set("run-status", "failed");
        open(credit);
        await vi.waitFor(() => expect(summary.value).toBe("Pay with credit"));
        click("template");
        await vi.waitFor(() => expect(document.querySelector<HTMLDialogElement>("#template-dialog")?.open).toBe(true));
        set("template-text", "Report {{scenario}} in {{environment}}\n{{actual}}");
        const templateText = document.querySelector<HTMLTextAreaElement>("#template-text")!;
        templateText.setSelectionRange(0, "Report".length);
        document.querySelector<HTMLButtonElement>("[data-markdown-target=template][data-markdown-format=bold]")?.click();
        document.querySelector<HTMLDetailsElement>("#template-preview-toggle summary")?.click();
        await vi.waitFor(() => expect(document.querySelector("#template-preview strong")?.textContent).toBe("Report"));
        click("save-template");
        await vi.waitFor(() => expect(history.template).toContain("**Report** {{scenario}}"));
        expect(description.value).toBe("Keep this **credit** draft");
        click("previous");
        await vi.waitFor(() => expect(description.value).toContain("**Report** Pay with debit in Staging"));

        const source = vi.spyOn(vscode.workspace, "openTextDocument").mockResolvedValue({ lineCount: 10 } as vscode.TextDocument);
        const reveal = vi.spyOn(vscode.window, "showTextDocument");
        click("source");
        await vi.waitFor(() => expect(reveal).toHaveBeenCalledWith(
          expect.objectContaining({ lineCount: 10 }),
          expect.objectContaining({ selection: new vscode.Range(7, 0, 7, 0) }),
        ));
        source.mockRestore();
        reveal.mockRestore();

        const log = path.join(root, "review.log");
        await fs.writeFile(log, "Checkout request details");
        const openDialog = vi.spyOn(vscode.window, "showOpenDialog").mockResolvedValueOnce([vscode.Uri.file(log), vscode.Uri.file(log)])
          .mockResolvedValueOnce([vscode.Uri.file(root)]).mockResolvedValueOnce([vscode.Uri.file(root)]);
        const clipboard = vi.spyOn(vscode.env.clipboard, "writeText");
        const confirm = vi.spyOn(vscode.window, "showWarningMessage").mockResolvedValueOnce(undefined)
          .mockResolvedValueOnce("Remove" as never);
        try {
          click("add");
          await vi.waitFor(() => expect(content("evidence-list")).toContain("review.log"));
          [...document.querySelectorAll<HTMLButtonElement>("#evidence-list button")].find((button) => button.textContent === "review.log")?.click();
          await vi.waitFor(() => expect(content("file-text")).toBe("Checkout request details"));
          const includeScreenshot = document.querySelector<HTMLInputElement>('[aria-label="Include declined.png"]');
          includeScreenshot?.click();
          await vi.waitFor(() => expect(content("evidence-total")).toContain("1 selected"));
          click("copy");
          await vi.waitFor(() => expect(clipboard).toHaveBeenCalledWith(expect.stringContaining("**Report** Pay with debit in Staging")));
          click("export");
          await vi.waitFor(() => expect(content("status")).toContain("Exported to"));
          const exported = (await fs.readdir(root)).find((name) => name.startsWith("specwright-defect-"))!;
          expect(await fs.readdir(path.join(root, exported))).toEqual(["1-review.log", "defect.md"]);
          expect(await fs.readFile(path.join(root, exported, "defect.md"), "utf8")).toContain("1-review.log");
          const openFile = hostFs.open.bind(hostFs);
          const storageFailure = vi.spyOn(hostFs, "open").mockImplementation(async (file, ...args) => {
            if (typeof file === "string" && path.basename(file) === "defect.md") {
              expect(await fs.readdir(path.dirname(file))).toEqual(["1-review.log"]);
              throw new Error("No space left for defect.md");
            }
            return openFile(file, ...args);
          });
          try {
            await vi.waitFor(() => expect(summary.disabled).toBe(false));
            click("export");
            expect(summary.disabled).toBe(true);
            await vi.waitFor(() => expect(content("status")).toContain("No space left for defect.md"));
            expect(summary.disabled).toBe(false);
            expect((await fs.readdir(root)).filter((name) => /specwright-defect-/.test(name))).toEqual([exported]);
            expect(await fs.readFile(log, "utf8")).toBe("Checkout request details");
          } finally {
            storageFailure.mockRestore();
          }
          await fs.writeFile(final, "This screenshot path now belongs to a different run.");
          history.begin(110);
          await history.addShard(110, {
            workingDir: root, command: "playwright test", success: false, exitCode: 1, workspaceRoot: root,
            details: [{ featurePath: filePath, scenarioName: "New result", status: "failed" }],
          });
          await history.seal(110, { ...sealed!, id: "new-run", createdAt: Date.now() });
          await vi.waitFor(() => expect(content("evidence-list")).toContain("Unavailable"));
          expect(summary.value).toBe("Debit checkout still rejects the payment");
          expect(document.querySelector<HTMLImageElement>("#screenshot")?.hasAttribute("src")).toBe(false);
          click("pin");
          await vi.waitFor(() => expect(content("runs")).toContain("(pinned)"));
          click("remove");
          await vi.waitFor(() => expect(confirm).toHaveBeenCalledOnce());
          expect(history.list()).toHaveLength(4);
          click("manage-runs");
          document.querySelector<HTMLInputElement>('#runs input[aria-label^="Clean up older.feature"]')?.click();
          expect(content("remove-selected")).toContain("(1)");
          set("date-range", "1");
          expect(document.querySelector<HTMLButtonElement>("#remove-selected")?.disabled).toBe(true);
          set("date-range", "0");
          const options = document.querySelectorAll<HTMLInputElement>("#runs input");
          options[0]?.click();
          options[0]?.click();
          expect(document.querySelector<HTMLButtonElement>("#remove-selected")?.disabled).toBe(true);
          for (const checkbox of options) {checkbox.click();}
          expect(content("remove-selected")).toContain("(3)");
          click("remove-selected");
          await vi.waitFor(() => expect(content("runs")).toContain("No runs match"));
          expect(confirm.mock.calls.at(-1)?.[1]).toMatchObject({
            modal: true, detail: expect.stringContaining(`older.feature · ${new Intl.DateTimeFormat(undefined, {
              dateStyle: "medium", timeStyle: "medium",
            }).format(olderCreatedAt)}`),
          });
          expect(await fs.readFile(log, "utf8")).toBe("Checkout request details");
        } finally {
          for (const spy of [openDialog, clipboard, confirm]) {spy.mockRestore();}
        }
      } finally {
        await dispose();
      }
    } finally {
      sink.dispose();
      executor.dispose();
      history.dispose();
      await fs.rm(root, { recursive: true, force: true });
    }
  });
});

describe("Releasing an uncertain Create", () => {
  const site = "mercury.atlassian.net";
  const otherSite = "venus.atlassian.net";
  const CHECKED = "I checked Jira" as never;

  async function editor() {
    const logger = Logger.create();
    const state = memoryState();
    const history = new DefectHistory(state, FeatureParser.create(logger));
    await recordCheckout(history, 1);
    const config = makeConfig();
    vi.spyOn(config, "xraySiteUrl", "get").mockReturnValue(site);
    vi.spyOn(config, "xrayDefaultProjectKey", "get").mockReturnValue("SHOP");
    const { dom, dispose, creds, send, open, close } = mount(history, state, os.tmpdir(), logger, config);
    const statuses: string[] = [];
    let shown: Extract<DefectsHostMessage, { type: "detail" }>["detail"] | undefined;
    dom.window.addEventListener("message", ({ data }: MessageEvent<DefectsHostMessage>) => {
      if (data.type === "status") {statuses.push(data.text);}
      if (data.type === "detail") {shown = data.detail;}
    });
    await creds.setJiraCredentials(site, "tester@example.com", "test-token");
    const jira = vi.fn<(url: string, init: RequestInit) => Promise<Response>>();
    vi.stubGlobal("fetch", jira);
    const confirm = vi.spyOn(vscode.window, "showWarningMessage").mockResolvedValue(undefined);
    dom.window.eval(await browserClientCode("defects"));
    const element = (id: string): HTMLButtonElement => dom.window.document.querySelector<HTMLButtonElement>(`#${id}`)!;
    const { id: runId, failures } = history.list()[0]!;
    const failureId = failures[0]!.id;
    const report = () => history.list()[0]?.failures[0]?.report;
    const savedFailure = () => new DefectHistory(state, FeatureParser.create(logger)).list()[0]?.failures[0];
    const setReport = (next: ReturnType<typeof report>) =>
      history.editFailure(runId, failureId, (current) => ({ ...current, report: next }));
    await vi.waitFor(() => expect(element("submit").disabled).toBe(false));
    return {
      element, creds, jira, confirm, report, statuses, savedFailure, setReport, close,
      status: () => element("status").textContent,
      savedReport: () => savedFailure()?.report,
      release: () => send({ type: "releaseCreate", runId, failureId }),
      show: async (next: ReturnType<typeof report>) => {
        await setReport(next);
        send({ type: "select", runId, failureId });
        await vi.waitFor(() => expect(shown?.report?.kind).toBe(next?.kind));
      },
      prepare: () => history.editFailure(runId, failureId, (current) => ({
        ...current, teamCase: { suite: "checkout", identity: { id: "pay-card", example: "visa" } },
        draft: { summary: "Card payment failed", description: "Declined", project: "SHOP", skipped: ["log-1"],
          added: [{ id: "log-1", file: path.join(os.tmpdir(), "missing.log"), version: "1", size: 4 }] },
      })),
      reopen: () => {open(undefined); send({ type: "ready" }); send({ type: "copy", runId, failureId });},
      dispose: async () => {
        vi.unstubAllGlobals();
        confirm.mockRestore();
        await dispose();
        history.dispose();
      },
    };
  }

  it.each([
    { connection: "with the original Jira connection", switchSite: false },
    { connection: "after switching and disconnecting Jira", switchSite: true },
  ])("names the original site in recovery and confirmation $connection", async ({ switchSite }) => {
    const view = await editor();
    const address = vi.spyOn(vscode.window, "showInputBox");
    const account = vi.spyOn(vscode.window, "showQuickPick").mockResolvedValue("Use saved Jira credentials" as never);
    const connection = view.element("connection");
    const recovery = view.element("check-jira");
    const createRequests = () => view.jira.mock.calls.flatMap(([url, { method }]) => method === "POST" ? [url] : []);
    const issueEndpoint = `https://${site}/rest/api/3/issue`;
    async function connectTo(host: string): Promise<void> {
      address.mockResolvedValueOnce(host);
      view.jira.mockResolvedValueOnce(Response.json({ accountId: "test-account" }));
      connection.click();
      await vi.waitFor(() => {
        expect(connection.textContent).toBe(`Jira Cloud · ${host}`);
        expect(connection.disabled).toBe(false);
      });
    }

    try {
      await view.prepare();
      const unreported = view.savedFailure();
      view.jira.mockResolvedValueOnce(new Response(new ReadableStream({
        start: (controller) => controller.error(new Error("connection reset")),
      }), { status: 201 }));
      view.element("submit").click();
      await vi.waitFor(() => {
        expect(view.status()).toBe("Jira may have created this bug. Check Jira and use Link existing to recover " +
          "the association. If Jira shows no bug, release this failure to create it again.");
        expect(recovery.hidden).toBe(false);
        expect(view.element("release-create").disabled).toBe(false);
      });
      expect(createRequests()).toEqual([issueEndpoint]);
      expect(view.savedReport()).toEqual({ site, kind: "creating" });
      expect(view.element("summary").value).toBe("Card payment failed");

      if (switchSite) {
        await view.creds.setJiraCredentials(otherSite, "other@example.com", "other-token");
        await connectTo(otherSite);
      }
      expect(recovery.hidden).toBe(false);
      expect.soft(recovery.textContent).toContain(`Check the original Jira site, ${site},`);
      expect(recovery.textContent).not.toContain(otherSite);

      view.element("release-create").click();
      await vi.waitFor(() => expect(view.confirm).toHaveBeenCalledOnce());
      expect.soft(view.confirm.mock.calls[0]).toEqual(["Release “Checkout 1” for another Create?",
        { modal: true, detail: expect.stringContaining(`Check the original Jira site, ${site},`) }, "I checked Jira"]);
      view.element("copy").click();
      await vi.waitFor(() => expect(view.status()).toBe("Copied the defect draft."));
      expect(view.savedReport()).toEqual({ site, kind: "creating" });
      expect(view.element("new-bug").disabled).toBe(true);
      expect(createRequests()).toEqual([issueEndpoint]);

      if (switchSite) {
        view.element("disconnect").click();
        await vi.waitFor(() => expect(view.status()).toBe("Disconnected from Jira."));
        expect(connection.textContent).toBe("Connect Jira Cloud");
        expect(recovery.hidden).toBe(false);
        expect.soft(recovery.textContent).toContain(`Check the original Jira site, ${site},`);
      }
      view.confirm.mockImplementationOnce(async () => {
        expect(view.savedReport()).toEqual({ site, kind: "creating" });
        return CHECKED;
      });
      view.element("release-create").click();
      await vi.waitFor(() => expect(recovery.hidden).toBe(true));
      expect(view.status()).toBe("Previous Create reviewed. You can create this bug again.");
      expect(view.confirm).toHaveBeenCalledTimes(2);
      expect(view.confirm.mock.calls[1]).toEqual(view.confirm.mock.calls[0]);
      expect(view.report()).toBeUndefined();
      expect(view.savedFailure()).toEqual(unreported);
      expect(view.element("summary").value).toBe("Card payment failed");
      expect(view.element("submit").textContent).toBe("Create bug");

      if (switchSite) {await connectTo(site);}
      view.jira.mockResolvedValueOnce(Response.json({ key: "SHOP-8" }, { status: 201 }));
      view.element("submit").click();
      await vi.waitFor(() => expect(view.element("open-issue").textContent).toBe("SHOP-8"));
      expect(view.status()).toBe("Created SHOP-8.");
      expect(view.savedReport()).toEqual({ site, key: "SHOP-8", kind: "created" });
      expect(createRequests()).toEqual([issueEndpoint, issueEndpoint]);
    } finally {
      address.mockRestore();
      account.mockRestore();
      await view.dispose();
    }
  });

  it("refuses a release while the Create is still running", async () => {
    const view = await editor();
    let respond!: (response: Response) => void;
    try {
      view.jira.mockImplementationOnce(() => new Promise((resolve) => {respond = resolve;}));
      view.confirm.mockResolvedValue(CHECKED);
      view.element("submit").click();
      await vi.waitFor(() => expect(view.jira).toHaveBeenCalledOnce());
      view.release();
      expect(view.status()).toBe("Create is still running for this failure. Wait for it to finish before releasing it.");
      expect(view.report()).toEqual({ site, kind: "creating" });
      expect(view.element("submit").disabled).toBe(true);

      respond(Response.json({ key: "SHOP-9" }, { status: 201 }));
      await vi.waitFor(() => expect(view.status()).toBe("Created SHOP-9."));
      expect(view.confirm).not.toHaveBeenCalled();
      expect(view.savedReport()).toEqual({ site, key: "SHOP-9", kind: "created" });
    } finally {
      await view.dispose();
    }
  });

  it.each(["created", "linked"] as const)("never drops a %s report", async (kind) => {
    const view = await editor();
    const saved = { site, key: "SHOP-10", kind };
    try {
      view.confirm.mockResolvedValue(CHECKED);
      await view.setReport(saved);
      view.release();
      view.element("copy").click();
      await vi.waitFor(() => expect(view.status()).toBe("Copied the defect draft."));
      expect(view.confirm).not.toHaveBeenCalled();
      expect(view.savedReport()).toEqual(saved);

      await view.setReport({ site, kind: "creating" });
      view.confirm.mockImplementationOnce(async () => {
        await view.setReport(saved);
        return CHECKED;
      });
      view.release();
      view.element("copy").click();
      await vi.waitFor(() => expect(view.statuses.filter((text) => text === "Copied the defect draft.")).toHaveLength(2));
      expect(view.confirm).toHaveBeenCalledOnce();
      expect(view.statuses.join()).not.toContain("Previous Create reviewed");
      expect(view.savedReport()).toEqual(saved);
    } finally {
      await view.dispose();
    }
  });

  it.each([
    [undefined, false], ["created", false], ["linked", false], ["creating", true],
  ] as const)("offers the release for a report of kind %s: %s", async (kind, offered) => {
    const view = await editor();
    try {
      await view.show(kind && { site, kind, ...(kind === "creating" ? {} : { key: "SHOP-10" }) });
      expect(view.element("release-create").closest("[hidden]") === null).toBe(offered);
    } finally {
      await view.dispose();
    }
  });

  it("disables the release while Link existing is running", async () => {
    const view = await editor();
    let respond!: (response: Response) => void;
    try {
      await view.show({ site, kind: "creating" });
      expect(view.element("release-create").disabled).toBe(false);
      view.jira.mockImplementationOnce(() => new Promise((resolve) => {respond = resolve;}));
      const issue = view.element("issue");
      issue.value = "SHOP-11";
      issue.dispatchEvent(new issue.ownerDocument.defaultView!.Event("input", { bubbles: true }));
      view.element("submit").click();
      await vi.waitFor(() => expect(view.jira).toHaveBeenCalledOnce());
      expect(view.element("release-create").disabled).toBe(true);
      respond(new Response(null, { status: 404 }));
      await vi.waitFor(() => expect(view.element("release-create").disabled).toBe(false));
      expect(view.savedReport()).toEqual({ site, kind: "creating" });
    } finally {
      await view.dispose();
    }
  });

  it("keeps the lock when the editor closes before the confirmation returns", async () => {
    const view = await editor();
    try {
      await view.show({ site, kind: "creating" });
      view.confirm.mockImplementationOnce(async () => {
        view.close();
        return CHECKED;
      });
      view.release();
      await vi.waitFor(() => expect(view.confirm).toHaveBeenCalledOnce());
      view.reopen();
      await vi.waitFor(() => expect(view.status()).toBe("Copied the defect draft."));
      expect(view.savedReport()).toEqual({ site, kind: "creating" });
    } finally {
      await view.dispose();
    }
  });
});

describe("Shared Defects editor", () => {
  it.each(["padded", "missing", "zero", "object"] as const)("keeps saved issues with %s IDs readable until Jira confirms them", async (kind) => {
    const site = "acme.atlassian.net";
    const credentials = { email: "alex@example.com", token: "test-alex" };
    const state = memoryState();
    const logger = Logger.create();
    const history = new DefectHistory(state, FeatureParser.create(logger));
    await recordCheckout(history, 1);
    const run = history.list()[0]!;
    await history.editFailure(run.id, run.failures[0]!.id, (failure) => ({
      ...failure, teamCase: { suite: "checkout", identity: { id: "pay-card" } },
    }));
    const config = makeConfig();
    const scope = { suite: "checkout", projects: ["SHOP"] };
    const defaults = [
      vi.spyOn(config, "defectsSuiteId", "get").mockReturnValue(scope.suite),
      vi.spyOn(config, "defectsProjects", "get").mockReturnValue(scope.projects),
      vi.spyOn(config, "xraySiteUrl", "get").mockReturnValue(site),
    ];
    const labels = ["sw-checkout", "sw1.checkout.pay-card"];
    const tracked = { id: "1234567890123456789012345678901", key: "SHOP-301",
      fields: { summary: "Confirmed checkout failure", labels } };
    const current = { id: "302", key: "SHOP-302", fields: { summary: "Current checkout failure", labels } };
    const other = { id: "304", key: "SHOP-304", fields: { summary: "Other saved checkout failure", labels } };
    const issues = [current, other, tracked];
    const tracker = new DefectTracking(state, () => undefined, () => Promise.resolve(undefined));
    const connection = { site, credentials, logger, signal: tracker.signal,
      fetchImpl: async () => Response.json({ issues, isLast: true }) };
    tracker.connect(connection, scope);
    await tracker.refresh(connection, scope);
    await tracker.settled();
    const cache = "specwright.defects.tracking.v1";
    type CachedIssue = Omit<TrackedDefect, "id"> & { id?: unknown };
    const saved = state.get<{ key: string; snapshot: { issues: CachedIssue[] } }>(cache)!;
    const staleRow = (issue: CachedIssue): CachedIssue => {
      const row: CachedIssue = { ...issue, id: { missing: undefined, padded: "000722", zero: "0", object: { value: "4112" } }[kind] };
      if (kind === "missing") {delete row.id;}
      return row;
    };
    const stale = staleRow({ ...saved.snapshot.issues[2]!, title: "Saved checkout failure" });
    saved.snapshot.issues[1] = staleRow(saved.snapshot.issues[1]!);
    saved.snapshot.issues[2] = stale;
    await state.update(cache, saved);
    let confirmLegacy = false;
    const transport = vi.fn(async (url: string) => {
      const route = new URL(url).pathname;
      if (route.endsWith("/search/jql")) {
        return Response.json({ issues: [
          current, confirmLegacy ? tracked : { ...tracked, id: stale.id }, { ...tracked, key: "SHOP-303", id: "1".repeat(33) },
        ], isLast: true });
      }
      if (route.endsWith("/changelog")) {return Response.json({ values: [] });}
      const issue = issues.find(({ id }) => route.endsWith(`/${id}`));
      return issue ? Response.json(issue) : new Response(null, { status: 400 });
    });
    vi.stubGlobal("fetch", transport);
    const external = vi.spyOn(vscode.env, "openExternal").mockResolvedValue(true);
    const view = mount(history, state, os.tmpdir(), logger, config);
    try {
      view.secrets.set(`specwright.xray:${site}:jiraEmail`, credentials.email);
      view.secrets.set(`specwright.xray:${site}:jiraToken`, credentials.token);
      view.dom.window.eval(await browserClientCode("defects"));
      const document = view.dom.window.document;
      const button = (id: string) => document.querySelector<HTMLButtonElement>(`#${id}`)!;
      const content = (id: string) => document.getElementById(id)?.textContent;
      const row = (key: string, list = "tracked-list") => [...document.querySelectorAll<HTMLButtonElement>(`#${list} button`)]
        .find(({ textContent }) => textContent?.includes(key))!;
      await vi.waitFor(() => {
        expect(content("associated-list")).toContain("Saved checkout failure");
        expect(content("associated-notice")).toContain("Refresh tracked defects");
        expect(row("SHOP-302", "associated-list").disabled).toBe(false);
      });
      expect(row("SHOP-301", "associated-list").disabled).toBe(true);
      expect(row("SHOP-304", "associated-list").disabled).toBe(true);
      row("SHOP-302", "associated-list").click();
      expect(button("submit").textContent).toBe("Link failure to SHOP-302");
      button("clear-associated").click();
      button("tracked-tab").click();
      await vi.waitFor(() => expect(content("tracked-notice")).toContain("incomplete list"));
      expect(content("tracked-title")).toBe(current.fields.summary);
      row("SHOP-301").click();
      expect(content("tracked-title")).toBe("Saved checkout failure");
      expect(content("tracked-activity-notice")).toContain("Refresh tracked defects");
      expect(content("tracked-list")).not.toContain("SHOP-303");
      expect(button("tracked-open").disabled).toBe(true);
      expect(button("tracked-transition").disabled).toBe(true);
      expect(button("tracked-verify").disabled).toBe(true);
      button("tracked-open").click();
      expect(external).not.toHaveBeenCalled();

      current.fields.summary = "Refreshed checkout failure";
      button("tracked-refresh").click();
      const savedIssues = () => state.get<typeof saved>(cache)?.snapshot.issues;
      await vi.waitFor(() => expect(savedIssues()?.[0]?.title).toBe(current.fields.summary));
      expect(savedIssues()?.map(({ key }) => key)).toEqual(["SHOP-302", "SHOP-304", "SHOP-301"]);
      expect(row("SHOP-304").getAttribute("aria-pressed")).toBe("false");
      expect(row("SHOP-301").getAttribute("aria-pressed")).toBe("true");
      expect(content("tracked-title")).toBe("Saved checkout failure");
      expect(button("tracked-open").disabled).toBe(true);
      expect(transport.mock.calls.filter(([url]) => new URL(url).pathname.includes("/issue/"))
        .every(([url]) => new URL(url).pathname.startsWith(`/rest/api/3/issue/${current.id}`))).toBe(true);
      row("SHOP-302").click();
      button("tracked-open").click();
      await vi.waitFor(() => expect(external.mock.calls[0]?.[0]?.toString()).toBe(`https://${site}/browse/SHOP-302`));

      row("SHOP-301").click();
      confirmLegacy = true;
      button("tracked-refresh").click();
      await vi.waitFor(() => expect(content("tracked-list")).toContain(tracked.fields.summary));
      expect(content("tracked-title")).toBe(tracked.fields.summary);
      expect(button("tracked-open").disabled).toBe(false);
      expect(row("SHOP-301").getAttribute("aria-pressed")).toBe("true");
      await vi.waitFor(() => expect(transport.mock.calls.some(([url]) => new URL(url).pathname.endsWith(`/issue/${tracked.id}/changelog`))).toBe(true));
      expect([...document.querySelectorAll("#tracked-list button")].filter(({ textContent }) => textContent?.includes("SHOP-301"))).toHaveLength(1);
      await vi.waitFor(() => expect(savedIssues()?.map(({ key, id }) => ({ key, id }))).toEqual([
        { key: current.key, id: current.id }, { key: tracked.key, id: tracked.id }, { key: other.key, id: stale.id },
      ]));
      button("tracked-open").click();
      await vi.waitFor(() => expect(external.mock.calls[1]?.[0]?.toString()).toBe(`https://${site}/browse/SHOP-301`));
    } finally {
      await view.dispose();
      history.dispose();
      vi.unstubAllGlobals();
      for (const mock of [...defaults, external]) {mock.mockRestore();}
    }
  });

  it("matches a recorded Visa example, preserves a draft on a teammate report, and shares checked evidence", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "specwright-team-defects-"));
    const filePath = path.join(root, "checkout.feature");
    const log = path.join(root, "gateway.log");
    const trace = path.join(root, "request.json");
    await fs.writeFile(filePath, [
      "Feature: Checkout", "  @SW_CASE_pay-card", "  Scenario Outline: Pay with <card>", "    Given I enter <card>",
      "    Examples:", "      | card | sw_example_id |", "      | Visa | visa |", "      | Amex | amex |",
    ].join("\n"));
    await fs.writeFile(log, "Reviewed gateway diagnostic");
    await fs.writeFile(trace, "Private request diagnostic");
    const workspace = { uri: vscode.Uri.file(root), name: "checkout", index: 0 };
    const find = vi.spyOn(vscode.workspace, "findFiles").mockResolvedValue([vscode.Uri.file(filePath)]);
    const folder = vi.spyOn(vscode.workspace, "getWorkspaceFolder").mockReturnValue(workspace);
    const logger = Logger.create();
    const parser = FeatureParser.create(logger);
    const state = memoryState();
    const history = new DefectHistory(state, parser, () => undefined, {
      suite: () => "checkout", cases: () => readDefectCases(parser),
    });
    const artifacts = new RunArtifactStore(state, logger, history);
    const result = JSON.stringify({
      config: { configFile: path.join(root, "playwright.config.ts") },
      suites: [{ title: "Pay with <card>", specs: [7, 8].map((line, index) => ({
        title: `Example #${index + 1}`, tests: [{
          projectName: "Chromium", annotations: [{ type: `${filePath}:${line}` }], results: [{
            status: "failed", error: { message: "Gateway timeout" }, attachments: index ? [] : [{ path: log }, { path: trace }],
          }],
        }],
      })) }],
    });
    const config = makeConfig({ workingDirectory: root, bddgenCommand: "" });
    const suite = vi.spyOn(config, "defectsSuiteId", "get").mockReturnValue("checkout");
    const projects = vi.spyOn(config, "defectsProjects", "get").mockReturnValue(["SHOP"]);
    const site = vi.spyOn(config, "xraySiteUrl", "get").mockReturnValue("acme.atlassian.net");
    const jiraProject = vi.spyOn(config, "xrayDefaultProjectKey", "get").mockReturnValue("SHOP");
    const configChanged = vi.spyOn(vscode.workspace, "onDidChangeConfiguration");
    const external = vi.spyOn(vscode.env, "openExternal").mockResolvedValue(true);
    const { executor } = makeExecutor(config, async () => ({ success: false, output: result, error: "", returnCode: 1 }), {
      workspace: { ...vscode.workspace, workspaceFolders: [workspace] },
    });
    const handle = artifacts.beginBatch({ kind: "feature", filePath });
    const sink = executor.registerArtifactSink(handle, artifacts);
    const makeIssue = (id: string, key: string, summary: string, example: string) => ({
      id, key, fields: {
        summary, updated: "2026-10-24T00:00:00Z", status: { id: "1", name: "Open" },
        labels: ["payments", "sw-checkout", "sw1.checkout.pay-card", `sw1.checkout.pay-card.${example}`],
        reporter: { displayName: "Priya Shah" }, assignee: { displayName: "Sam Lee" }, priority: { name: "High" },
      },
    });
    const teammate = makeIssue("30800", "SHOP-308", "Visa checkout gateway timeout", "visa");
    const visaId = "12345678901234567890123456789012";
    const amexId = "1234567890123456789012345";
    const issues = [
      makeIssue(visaId, "SHOP-305", "Visa checkout declines valid cards", "visa"),
      makeIssue(amexId, "SHOP-306", "Amex checkout sends a second receipt", "amex"),
    ];
    issues[1]!.fields.assignee.displayName = "";
    issues[1]!.fields.priority.name = "";
    issues[1]!.fields.reporter.displayName = "";
    issues[1]!.fields.updated = "unknown";
    issues[1]!.fields.labels.push("sw1.checkout.removed-case");
    const registered = makeIssue("30900", "SHOP-309", "Amex card fails in a separate way", "amex");
    registered.fields.labels = [];
    let labelsAllowed = false;
    let partial = false;
    let pendingCase: Promise<Response> | undefined;
    const uploads: string[] = [];
    const transport = vi.fn(async (url: string, init: RequestInit) => {
      const route = new URL(url).pathname;
      if (route.endsWith("/search/jql")) {
        const { jql } = JSON.parse(String(init.body)) as { jql: string };
        const labels = Array.from(jql.matchAll(/labels = "([^"]+)"/g), (match) => match[1] ?? "");
        if (pendingCase && labels.includes("sw1.checkout.pay-card.visa")) {return pendingCase;}
        return Response.json({ isLast: !partial, issues: issues.filter(({ fields }) => labels.every((label) => fields.labels.includes(label))) });
      }
      if (route.endsWith("/changelog")) {return Response.json({ values: [{
        author: { displayName: "Sam Lee" }, created: "2026-10-24T00:00:00Z",
        items: [{ field: "assignee", toString: "Sam Lee" }],
      }] });}
      if (route.endsWith("/transitions")) {return Response.json({ transitions: [] });}
      if (route.endsWith("/attachment/meta")) {return Response.json({ enabled: true, uploadLimit: 10_000 });}
      if (route.endsWith("/issue") && init.method === "POST") {
        issues.unshift(registered);
        return Response.json({ id: registered.id, key: registered.key }, { status: 201 });
      }
      if (route.endsWith("/30900") && init.method === "PUT") {
        if (!labelsAllowed) {return new Response(null, { status: 403 });}
        const { update } = JSON.parse(String(init.body)) as { update: { labels: { add: string }[] } };
        registered.fields.labels.push(...update.labels.map(({ add }) => add));
        return new Response(null, { status: 204 });
      }
      if (route.endsWith(`/${teammate.id}/attachments`)) {
        uploads.push(await new Response(init.body).text());
        return Response.json([{ id: "607", filename: "gateway.log" }]);
      }
      const issue = issues.find(({ id, key }) => route.endsWith(`/${id}`) || route.endsWith(`/${key}`));
      return issue ? Response.json(issue) : new Response(null, { status: 400 });
    });
    vi.stubGlobal("fetch", transport);
    try {
      await executor.runScenarioWithOutput({ filePath, artifactBatch: handle });
      artifacts.sealBatch(handle, "complete");
      await history.ready();
      expect(history.list()[0]?.failures[0]?.teamCase).toEqual({ suite: "checkout", identity: { id: "pay-card", example: "visa" } });
      const mounted = mount(history, state, root, logger, config, () => true, (signal) => readDefectCases(parser, signal));
      try {
        await mounted.creds.setJiraCredentials("acme.atlassian.net", "alex@example.com", "test-alex");
        let trackingEpoch = 0;
        const layoutMessages: DefectsHostMessage[] | undefined =
          process.env["SPECWRIGHT_BROWSER_DEFECTS_ACCEPTANCE"] === "1" ? [] : undefined;
        mounted.dom.window.addEventListener("message", (event: MessageEvent<DefectsHostMessage>) => {
          layoutMessages?.push(event.data);
          if (event.data.type === "tracking") {trackingEpoch = event.data.tracking?.epoch ?? 0;}
        });
        mounted.dom.window.eval(await browserClientCode("defects"));
        const document = mounted.dom.window.document;
        const button = (id: string) => document.querySelector<HTMLButtonElement>(`#${id}`)!;
        const content = (id: string) => document.getElementById(id)?.textContent;
        const filter = (id: string, value: string, event = "change"): void => {
          document.querySelector<HTMLInputElement>(`#${id}`)!.value = value;
          document.getElementById(id)?.dispatchEvent(new mounted.dom.window.Event(event, { bubbles: true }));
        };
        const summary = document.querySelector<HTMLInputElement>("#summary")!;
        const include = () => document.querySelector<HTMLInputElement>('[aria-label="Include request.json"]')!;
        await vi.waitFor(() => expect(content("associated-list")).toContain("Visa checkout declines valid cards"));
        expect(content("associated-list")).not.toContain("Amex");
        expect(content("associated-list")).toContain("Priya Shah");
        expect(summary.value).toBe("Pay with Visa");
        if (layoutMessages) {
          const { checkDefectsLayout } = await import("./helpers/defects-layout.mjs");
          await checkDefectsLayout(layoutMessages);
        }
        summary.value = "Visa draft retained while tracking";
        summary.dispatchEvent(new mounted.dom.window.Event("input", { bubbles: true }));
        button("tracked-tab").click();
        await vi.waitFor(() => expect(content("tracked-title")).toContain("Visa checkout declines valid cards"));
        expect(content("tracked-issue-status")).toBe("Open");
        expect(content("tracked-metadata")).toContain("Sam Lee");
        await vi.waitFor(() => expect(content("tracked-cases")).toContain("Pay with <card> / visa"));
        await vi.waitFor(() => expect(content("tracked-local")).toBe("Failed in checkout.feature"));
        await vi.waitFor(() => expect(content("tracked-activity")).toContain("assignee: None → Sam Lee"));
        const trackedRow = (key: string) => [...document.querySelectorAll<HTMLButtonElement>("#tracked-list button")]
          .find((entry) => entry.textContent?.includes(key))!;
        trackedRow("SHOP-306").click();
        await vi.waitFor(() => expect(content("tracked-title")).toContain("Amex checkout sends a second receipt"));
        expect(document.activeElement).toBe(button("tracked-open"));
        const trackedSearch = document.querySelector<HTMLInputElement>("#tracked-search")!;
        trackedSearch.focus();
        filter("tracked-search", "second receipt", "input");
        expect(document.activeElement).toBe(trackedSearch);
        expect(content("tracked-title")).toContain("Amex checkout sends a second receipt");
        filter("tracked-search", "", "input");
        trackedRow("SHOP-305").click();
        await vi.waitFor(() => expect(content("tracked-title")).toContain("Visa checkout declines valid cards"));
        await vi.waitFor(() => expect(content("tracked-local")).toBe("Failed in checkout.feature"));
        const mixed = {
          state: "complete", caseName: "Pay with Visa", runId: "verification-run",
          original: { name: "Pay with Visa", outcome: "failed", error: "Gateway timeout", evidence: [],
            project: "Chromium", environment: "Staging" },
          result: { outcome: "passed", multipleProjects: true, mixedEnvironments: true, flaky: false },
        } satisfies DefectVerification;
        const comparison = (id: string, verification: DefectVerification, epoch = trackingEpoch): void => {
          const message: DefectsHostMessage = { type: "verification", id, epoch, verification };
          mounted.dom.window.dispatchEvent(new mounted.dom.window.MessageEvent("message", { data: message }));
        };
        comparison(amexId, mixed);
        comparison(visaId, mixed, trackingEpoch + 1);
        expect(content("verification-status")).toBe("");
        expect(button("tracked-verify").disabled).toBe(false);
        button("tracked-verify").click();
        comparison(visaId, { state: "running", notice: "Verifying fix…" });
        expect(button("tracked-verify").disabled).toBe(true);
        expect(button("tracked-verify-cancel").hidden).toBe(false);
        button("tracked-verify-cancel").click();
        comparison(visaId, { state: "cancelled", notice: "Verification was cancelled." });
        expect(button("tracked-verify").disabled).toBe(false);
        expect(content("verification-status")).toBe("Verification was cancelled.");
        comparison(visaId, mixed);
        expect(content("verification-current")).toContain("Project: Multiple projects (changed) · Environment: Mixed or unreported (changed)");
        comparison(visaId, { ...mixed, original: undefined, result: { outcome: "passed", flaky: true } });
        expect(content("verification-original")).toBe("Original local failure and evidence are unavailable.");
        expect(content("verification-status")).toBe("Verification passed after retry · Pay with Visa");
        comparison(visaId, {
          ...mixed,
          original: { ...mixed.original, environment: undefined, project: undefined, failedStep: "Then a receipt appears",
            evidence: [{ name: "gateway.log", unavailable: false }, { name: "trace.txt", unavailable: true }] },
          result: { outcome: "timed-out", project: "Chromium", environment: "QA", flaky: false,
            failedStep: "Then checkout ends", error: "Still waiting" },
        });
        expect(content("verification-original")).toContain("Project: Unknown · Environment: Unknown");
        expect(content("verification-original")).toContain("Failed step: Then a receipt appears");
        expect(content("verification-original")).toContain("gateway.log");
        expect(content("verification-original")).toContain("trace.txt (unavailable)");
        expect(content("verification-current")).toContain("Failed step: Then checkout ends");
        expect(content("verification-current")).toContain("Still waiting");
        expect(transport.mock.calls.some(([url]) => new URL(url).pathname.endsWith(`/issue/${visaId}/changelog`))).toBe(true);
        button("tracked-open").click();
        await vi.waitFor(() => expect(external.mock.calls[0]?.[0]?.toString()).toBe("https://acme.atlassian.net/browse/SHOP-305"));
        button("tracked-transition").click();
        await vi.waitFor(() => expect(content("status")).toContain("no available transitions"));
        const cases = document.querySelectorAll("#tracked-cases li");
        expect(cases).toHaveLength(1);
        const lookups = () => transport.mock.calls.filter(([, init]) => String(init.body).includes("sw1.checkout.pay-card.visa")).length;
        const previousLookups = lookups();
        button("tracked-review").click();
        expect(document.getElementById("failed-view")?.hidden).toBe(false);
        expect(document.activeElement).toBe(document.getElementById("review-heading"));
        await vi.waitFor(() => expect(lookups()).toBeGreaterThan(previousLookups));
        await vi.waitFor(() => expect(content("associated-notice")).toBe(""));
        expect(summary.value).toBe("Visa draft retained while tracking");

        summary.value = "Alex's reviewed gateway draft";
        summary.dispatchEvent(new mounted.dom.window.Event("input", { bubbles: true }));
        include().click();
        issues.unshift(teammate);
        button("submit").click();
        await vi.waitFor(() => expect(content("associated-notice")).toContain("A new associated bug appeared"));
        await vi.waitFor(() => expect(button("submit").disabled).toBe(false));
        expect(summary.value).toBe("Alex's reviewed gateway draft");
        expect(include().checked).toBe(false);
        expect(transport.mock.calls.filter(([url]) => new URL(url).pathname === "/rest/api/3/issue")).toHaveLength(0);
        const pick = [...document.querySelectorAll<HTMLButtonElement>("#associated-list button")]
          .find((entry) => entry.textContent?.includes("SHOP-308"))!;
        pick.click();
        expect(button("submit").textContent).toBe("Link failure to SHOP-308");
        expect(button("new-bug").getAttribute("aria-pressed")).toBe("false");
        expect(document.getElementById("issue-field")?.hidden).toBe(true);
        button("clear-associated").click();
        expect(button("submit").textContent).toBe("Create bug");
        [...document.querySelectorAll<HTMLButtonElement>("#associated-list button")]
          .find((entry) => entry.textContent?.includes("SHOP-308"))?.click();
        button("new-bug").click();
        expect(button("submit").textContent).toBe("Create bug");
        [...document.querySelectorAll<HTMLButtonElement>("#associated-list button")]
          .find((entry) => entry.textContent?.includes("SHOP-308"))?.click();
        button("link-mode").click();
        expect(button("submit").textContent).toBe("Link existing");
        expect(document.getElementById("issue-field")?.hidden).toBe(false);
        [...document.querySelectorAll<HTMLButtonElement>("#associated-list button")]
          .find((entry) => entry.textContent?.includes("SHOP-308"))?.click();
        let finishCase!: (value: Response) => void;
        pendingCase = new Promise<Response>((resolve) => {finishCase = resolve;});
        let finishCredentials!: () => void;
        const waitForCredentials = new Promise<void>((resolve) => {finishCredentials = resolve;});
        const readCredentials = mounted.creds.getJiraCredentials.bind(mounted.creds);
        const credentials = vi.spyOn(mounted.creds, "getJiraCredentials");
        const run = history.list()[0]!;
        const failureId = run.failures[0]!.id;
        try {
          const beforeLookup = lookups();
          mounted.send({ type: "select", runId: run.id, failureId });
          await vi.waitFor(() => expect(lookups()).toBeGreaterThan(beforeLookup));
          [...document.querySelectorAll<HTMLButtonElement>("#associated-list button")]
            .find((entry) => entry.textContent?.includes("SHOP-308"))?.click();
          expect(button("submit").textContent).toBe("Link failure to SHOP-308");
          credentials.mockImplementationOnce(async (host) => {
            await waitForCredentials;
            return readCredentials(host);
          });
          const beforeCredentials = credentials.mock.calls.length;
          button("submit").click();
          await vi.waitFor(() => expect(credentials.mock.calls.length).toBeGreaterThan(beforeCredentials));

          teammate.id = "9876543210987654321098765432101";
          teammate.fields.summary = "Visa checkout gateway timeout after recheck";
          finishCase(Response.json({ isLast: false, issues: [teammate, issues[1]!] }));
          pendingCase = undefined;
          await vi.waitFor(() => expect(content("associated-list")).toContain(teammate.fields.summary));
          expect([...document.querySelectorAll("#associated-list button")].filter(({ textContent }) => textContent?.includes("SHOP-308"))).toHaveLength(1);
          expect(button("submit").textContent).toBe("Link existing");
          finishCredentials();
          await vi.waitFor(() => expect(content("status")).toContain("Select an associated issue"));
          expect(history.list()[0]?.failures[0]?.report).toBeUndefined();
          expect(uploads).toHaveLength(0);
          expect(transport.mock.calls.some(([url]) => new URL(url).searchParams.get("fields") === "issuetype")).toBe(false);
        } finally {
          finishCase(Response.json({ isLast: true, issues: [] }));
          pendingCase = undefined;
          finishCredentials();
          credentials.mockRestore();
        }

        await vi.waitFor(() => expect(button("submit").disabled).toBe(false));
        [...document.querySelectorAll<HTMLButtonElement>("#associated-list button")]
          .find((entry) => entry.textContent?.includes(teammate.fields.summary))?.click();
        button("submit").click();
        await vi.waitFor(() => expect(content("status")).toContain("Uploaded 1 selected file(s)."));
        expect(uploads).toHaveLength(1);
        expect(uploads[0]).toContain("Reviewed gateway diagnostic");
        expect(uploads[0]).not.toContain("Private request diagnostic");
        expect(history.list()[0]?.failures[0]?.report).toMatchObject({
          key: "SHOP-308", id: teammate.id, tracking: { suite: "checkout", pending: false },
        });
        expect(transport.mock.calls.some(([url]) => {
          const route = new URL(url);
          return route.pathname.endsWith(`/issue/${teammate.id}`) && route.searchParams.get("fields") === "issuetype";
        })).toBe(true);

        button("next").click();
        await vi.waitFor(() => expect(summary.value).toBe("Pay with Amex"));
        await vi.waitFor(() => expect(content("associated-list")).toContain("Amex checkout sends a second receipt"));
        button("submit").click();
        await vi.waitFor(() => expect(content("tracking-receipt")).toBe("Tracking pending"));
        expect(content("status")).toContain("Jira denied permission to edit the Labels field");
        button("keep-local").click();
        await vi.waitFor(() => expect(button("share-with-team").textContent).toBe("Share with team"));
        labelsAllowed = true;
        button("share-with-team").click();
        await vi.waitFor(() => expect(content("tracking-receipt")).toBe("Shared with team"));
        expect(transport.mock.calls.filter(([url]) => new URL(url).pathname === "/rest/api/3/issue")).toHaveLength(1);
        expect(registered.fields.labels).toContain("sw1.checkout.pay-card.amex");

        const refreshSuite = (value: string): void => {
          suite.mockReturnValue(value);
          configChanged.mock.calls.at(-1)?.[0]({
            affectsConfiguration: (key) => key === "playwrightBddRunner.defects.suiteId",
          });
        };
        refreshSuite("refunds");
        await vi.waitFor(() => expect(content("associated-notice")).toContain("no unique case and example ID"));
        expect(content("associated-list")).not.toContain("Amex checkout sends a second receipt");
        refreshSuite("checkout");
        await vi.waitFor(() => expect(content("associated-list")).toContain("Amex checkout sends a second receipt"));
        await history.remove(history.list().map(({ id }) => id));
        button("tracked-tab").click();
        await vi.waitFor(() => expect(content("tracked-list")).toContain("Visa checkout gateway timeout"));
        expect(content("tracked-list")).toContain("Amex checkout sends a second receipt");
        expect(content("tracked-list")).toContain("Amex card fails in a separate way");
        filter("tracked-owner", "Sam Lee");
        expect(content("tracked-list")).not.toContain("Amex checkout sends a second receipt");
        filter("tracked-owner", "");
        filter("tracked-search", "second receipt", "input");
        expect(content("tracked-list")).not.toContain("Visa checkout gateway timeout");
        expect(content("tracked-metadata")).toContain("Unassigned");
        expect(content("tracked-cases")).toContain("Unmapped case removed-case");
        document.querySelector<HTMLButtonElement>("#tracked-list button")?.click();
        filter("tracked-search", "no results", "input");
        expect(content("tracked-count")).toContain("No defects match");
        filter("tracked-search", "", "input");
        filter("tracked-project", "SHOP");
        filter("tracked-status", "Open");
        expect(content("tracked-list")).toContain("Visa checkout gateway timeout");
        partial = true;
        button("tracked-refresh").click();
        await vi.waitFor(() => expect(content("tracked-notice")).toContain("incomplete list"));
        const save = state.update.bind(state);
        let deleting!: () => void;
        let release!: () => void;
        const deletionStarted = new Promise<void>((resolve) => {deleting = resolve;});
        const allowDeletion = new Promise<void>((resolve) => {release = resolve;});
        const cacheWrite = vi.spyOn(state, "update").mockImplementation(async (key, value) => {
          if (key === "specwright.defects.tracking.v1" && value === undefined) {
            deleting();
            await allowDeletion;
          }
          await save(key, value);
        });
        try {
          button("disconnect").click();
          await deletionStarted;
          expect(content("tracked-notice")).toContain("Connect Jira Cloud");
          expect(content("tracked-list")).not.toContain("Visa checkout gateway timeout");
          expect(content("status")).not.toBe("Disconnected from Jira.");
          release();
          await vi.waitFor(() => expect(content("status")).toBe("Disconnected from Jira."));
          expect(state.get("specwright.defects.tracking.v1")).toBeUndefined();
        } finally {
          release();
          cacheWrite.mockRestore();
        }
      } finally {
        await mounted.dispose();
      }
    } finally {
      sink.dispose();
      await executor.dispose();
      history.dispose();
      vi.unstubAllGlobals();
      for (const mock of [find, folder, suite, projects, site, jiraProject, configChanged, external]) {mock.mockRestore();}
      await fs.rm(root, { recursive: true, force: true });
    }
  });
});

it("names the feature file that prevents case matching for a recorded failure", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "specwright-blocked-cases-"));
  const checkout = path.join(root, "checkout.feature");
  const large = path.join(root, "large.feature");
  await fs.writeFile(checkout, "Feature: Checkout\n  @SW_CASE_pay-card\n  Scenario: Pay by card\n    Given a card\n");
  await fs.writeFile(large, `Feature: Private catalogue\n${" ".repeat(300 * 1024)}`);
  const find = vi.spyOn(vscode.workspace, "findFiles").mockResolvedValue([checkout, large].map((file) => vscode.Uri.file(file)));
  const folder = vi.spyOn(vscode.workspace, "getWorkspaceFolder").mockReturnValue({ uri: vscode.Uri.file(root), name: "checkout", index: 0 });
  const logger = Logger.create();
  const parser = FeatureParser.create(logger);
  const state = memoryState();
  const readCases = vi.fn((signal: AbortSignal) => readDefectCases(parser, signal));
  const history = new DefectHistory(state, parser, () => undefined, {
    suite: () => "checkout", cases: (signal) => readDefectCases(parser, signal),
  });
  const config = makeConfig({ workingDirectory: root });
  vi.spyOn(config, "defectsSuiteId", "get").mockReturnValue("checkout");
  vi.spyOn(config, "defectsProjects", "get").mockReturnValue(["SHOP"]);
  vi.spyOn(config, "xraySiteUrl", "get").mockReturnValue("acme.atlassian.net");
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({ issues: [], isLast: true })));
  history.begin(1);
  await history.addShard(1, {
    workingDir: root, workspaceRoot: root, command: "playwright test", success: false, exitCode: 1,
    fileVersions: new Map([[normalizePathKey(checkout), sourceFileVersion(checkout)!]]),
    details: ["Chromium", "WebKit"].map((projectName) => ({
      featurePath: checkout, scenarioName: "Pay by card", lineNumber: 3, projectName, status: "failed" as const,
    })),
  });
  await history.seal(1, { id: "checkout-1", createdAt: Date.now(), results: [], shards: [], preflight: [],
    selection: { kind: "suite" }, state: "complete" });
  expect(history.list()[0]?.failures[0]?.teamCase).toBeUndefined();
  const { dom, dispose, creds } = mount(history, state, root, logger, config, () => true, readCases);
  try {
    dom.window.eval(await browserClientCode("defects"));
    const notice = () => dom.window.document.getElementById("associated-notice")?.textContent;
    await vi.waitFor(() => expect(notice()).toContain("no unique case and example ID"));
    expect(readCases).not.toHaveBeenCalled();
    await creds.setJiraCredentials("acme.atlassian.net", "alex@example.com", "test-alex");
    await vi.waitFor(() => expect(notice()).toContain("large.feature exceeds 256 KiB"));
    expect(notice()).toContain("link an issue by key");
    expect(notice()).not.toContain("Private catalogue");
    const scans = readCases.mock.calls.length;
    const summary = dom.window.document.getElementById("position");
    dom.window.document.querySelector<HTMLButtonElement>("#next")!.click();
    await vi.waitFor(() => expect(notice()).toContain("large.feature exceeds 256 KiB"));
    expect(summary?.textContent).toBe("2 of 2");
    expect(readCases).toHaveBeenCalledTimes(scans);
  } finally {
    vi.unstubAllGlobals();
    await dispose();
    history.dispose();
    find.mockRestore();
    folder.mockRestore();
    await fs.rm(root, { recursive: true, force: true });
  }
});

it("keeps keyboard focus on the run or failure that was selected", async () => {
  const root = os.tmpdir();
  const logger = Logger.create();
  const state = memoryState();
  const history = new DefectHistory(state, FeatureParser.create(logger));
  for (const index of [1, 2]) {
    history.begin(index);
    await history.addShard(index, {
      workingDir: root, command: "playwright test", success: false, exitCode: 1,
      details: ["Visa", "Amex"].map((card) => ({
        featurePath: path.join(root, "checkout.feature"), scenarioName: `${card} ${index}`, status: "failed" as const,
      })),
    });
    await history.seal(index, { id: `checkout-${index}`, createdAt: Date.now(), results: [], shards: [], preflight: [],
      selection: { kind: "suite" }, state: "complete" });
  }
  const { dom, dispose } = mount(history, state, root, logger);
  try {
    dom.window.eval(await browserClientCode("defects"));
    const document = dom.window.document;
    const summary = document.querySelector<HTMLInputElement>("#summary")!;
    await vi.waitFor(() => expect(summary.value).toBe("Visa 2"));
    const activate = (list: string): void => {
      const row = document.querySelectorAll<HTMLButtonElement>(`#${list} .row`)[1]!;
      row.focus();
      row.click();
      const selected = document.querySelectorAll<HTMLButtonElement>(`#${list} .row`)[1]!;
      expect(selected.getAttribute("aria-pressed")).toBe("true");
      expect(document.activeElement).toBe(selected);
    };
    activate("runs");
    await vi.waitFor(() => expect(summary.value).toBe("Visa 1"));
    activate("failures");
    await vi.waitFor(() => expect(summary.value).toBe("Amex 1"));
    summary.focus();
    await history.pin("checkout-2");
    await vi.waitFor(() => expect(document.getElementById("runs")?.textContent).toContain("(pinned)"));
    expect(document.activeElement).toBe(summary);
  } finally {
    await dispose();
    history.dispose();
  }
});
