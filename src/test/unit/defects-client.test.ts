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
import { DefectsPanel } from "../../defects/defects-panel";
import { FeatureParser } from "../../parsers/feature-parser";
import { RunArtifactStore } from "../../traceability/run-artifact-store";
import { Logger } from "../../utils/logger";
import { PlaywrightJsonParser } from "../../utils/playwright-json-parser";
import type { ExtensionConfig } from "../../core/extension-config";
import { XrayCredentialStore } from "../../xray/xray-credential-store";
import type { DefectsHostMessage } from "../../webview/defects-protocol";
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
      dom.window.dispatchEvent(new dom.window.MessageEvent("message", { data: value }));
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

describe("Defects editor", () => {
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
    const record = async (index: number): Promise<void> => {
      history.begin(index);
      await history.addShard(index, {
        workingDir: root, command: "playwright test", success: false, exitCode: 1,
        details: [{ featurePath: path.join(root, "checkout.feature"), scenarioName: `Checkout ${index}`, status: "failed" }],
      });
      await history.seal(index, { id: `checkout-${index}`, createdAt: Date.now(), results: [], shards: [], preflight: [],
        selection: { kind: "suite" }, state: "complete" });
    };
    for (let index = 1; index <= 30; index += 1) {await record(index);}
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
      await record(31);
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
        click("previous");
        await vi.waitFor(() => expect(summary.value).toBe("Debit checkout still rejects the payment"));
        expect(new DefectHistory(state, FeatureParser.create(logger)).list()[0]?.failures[0]?.draft?.summary)
          .toBe("Debit checkout still rejects the payment");
        set("search", "Firefox", "input");
        await vi.waitFor(() => expect(summary.value).toBe("Pay with credit"));
        expect(description.value).toBe("Keep this credit draft");
        set("search", "Staging", "input");
        await vi.waitFor(() => expect(summary.value).toBe("Debit checkout still rejects the payment"));
        set("search", "no matching scenario", "input");
        expect(content("runs")).toContain("No runs match");
        const credit = { uri: vscode.Uri.file(filePath), range: new vscode.Range(8, 0, 8, 0) };
        open(credit);
        await vi.waitFor(() => expect(summary.value).toBe("Pay with credit"));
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
        click("save-template");
        await vi.waitFor(() => expect(history.template).toContain("Report {{scenario}}"));
        expect(description.value).toBe("Keep this credit draft");
        click("previous");
        await vi.waitFor(() => expect(description.value).toContain("Report Pay with debit in Staging"));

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
          await vi.waitFor(() => expect(clipboard).toHaveBeenCalledWith(expect.stringContaining("Report Pay with debit in Staging")));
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

describe("Shared Defects editor", () => {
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
    const issues = [
      makeIssue("30500", "SHOP-305", "Visa checkout declines valid cards", "visa"),
      makeIssue("30600", "SHOP-306", "Amex checkout sends a second receipt", "amex"),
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
    const uploads: string[] = [];
    const transport = vi.fn(async (url: string, init: RequestInit) => {
      const route = new URL(url).pathname;
      if (route.endsWith("/search/jql")) {
        const { jql } = JSON.parse(String(init.body)) as { jql: string };
        const labels = Array.from(jql.matchAll(/labels = "([^"]+)"/g), (match) => match[1] ?? "");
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
      if (route.endsWith("/30800/attachments")) {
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
        button("tracked-tab").click();
        await vi.waitFor(() => expect(content("tracked-title")).toContain("Visa checkout declines valid cards"));
        expect(content("tracked-issue-status")).toBe("Open");
        expect(content("tracked-metadata")).toContain("Sam Lee");
        await vi.waitFor(() => expect(content("tracked-cases")).toContain("Pay with <card> / visa"));
        await vi.waitFor(() => expect(content("tracked-local")).toBe("Failed in checkout.feature"));
        await vi.waitFor(() => expect(content("tracked-activity")).toContain("assignee: None → Sam Lee"));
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
        await vi.waitFor(() => expect(lookups()).toBeGreaterThan(previousLookups));
        await vi.waitFor(() => expect(content("associated-notice")).toBe(""));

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
        button("submit").click();
        await vi.waitFor(() => expect(content("status")).toContain("Uploaded 1 selected file(s)."));
        expect(uploads).toHaveLength(1);
        expect(uploads[0]).toContain("Reviewed gateway diagnostic");
        expect(uploads[0]).not.toContain("Private request diagnostic");
        expect(history.list()[0]?.failures[0]?.report).toMatchObject({ key: "SHOP-308", tracking: { suite: "checkout", pending: false } });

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
