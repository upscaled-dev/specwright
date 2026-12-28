import { JSDOM } from "jsdom";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as vscode from "vscode";
import { JIRA_SITE_KEY } from "../../defects/jira-connection-setup";
import fixture from "../../impact-analysis/example/project.json";
import { ProjectSearch } from "../../impact-analysis/project-search";
import type { BuildIndex } from "../../impact-analysis/project-session";
import { ProjectPanel } from "../../stories/project-panel";
import type { ProjectSearchView } from "../../webview/project-search-protocol";
import { XrayCredentialStore } from "../../xray/xray-credential-store";
import { jiraBasicAuthHeader } from "../../xray/jira-request";
import { browserClientCode } from "./helpers/browser-client-bundle.mjs";
import { makeContext, memento } from "./helpers/command-manager-harness";

interface Host {
  __revealCount: number;
  __receive(message: unknown): Promise<void>;
  webview: { html: string; __posted: unknown[]; postMessage(message: unknown): Promise<boolean> };
}

const windowStub = vscode.window as unknown as { __webviewPanels: Host[]; __resetWebviewPanels(): void };
const email = "reader@example.invalid";
const token = "private-jira-token";
const updated = "2026-11-24T12:00:00.000Z";
const rows = fixture.issues.map(({ id, key, ...fields }) => ({ id, key, fields: { ...fields, updated } }));
const all = { issues: rows, isLast: true };
const inline: BuildIndex = async issues => {
  const index = new ProjectSearch(issues);
  return { search: async (query, page) => index.search(query, page), dispose() {} };
};
const documents: JSDOM[] = [];

afterEach(() => {
  windowStub.__resetWebviewPanels();
  for (const dom of documents.splice(0)) {dom.window.close();}
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

async function open(options: {
  saved?: boolean;
  site?: string;
  buildIndex?: BuildIndex;
  beforeOpen?: (store: XrayCredentialStore, shared: ReturnType<typeof makeContext>) => void;
} = {}) {
  const bundle = await browserClientCode("project-search");
  const fetch = vi.fn<typeof globalThis.fetch>();
  vi.stubGlobal("fetch", fetch);
  const shared = makeContext();
  const secrets = new Map<string, string>();
  const store = new XrayCredentialStore({
    keys: async () => [...secrets.keys()],
    get: async key => secrets.get(key),
    store: async (key, value) => {secrets.set(key, value);},
    delete: async key => {secrets.delete(key);},
    onDidChange: () => ({ dispose() {} }),
  }, shared.workspaceTrust);
  if (options.saved ?? true) {await store.setJiraCredentials(fixture.site, email, token);}
  const workspaceState = memento();
  if (options.site !== "") {await workspaceState.update(JIRA_SITE_KEY, options.site ?? fixture.site);}
  options.beforeOpen?.(store, shared);
  const panel = new ProjectPanel({
    context: { extensionUri: shared.extensionUri, workspaceState } as vscode.ExtensionContext,
    shared, credentials: store, buildIndex: options.buildIndex ?? inline,
  });
  panel.open();
  const host = windowStub.__webviewPanels.at(-1)!;
  let dom: JSDOM | undefined;
  const post = host.webview.postMessage;
  vi.spyOn(host.webview, "postMessage").mockImplementation(message => {
    if (dom) {dom.window.dispatchEvent(new dom.window.MessageEvent("message", { data: message }));}
    return post(message);
  });
  let pending: Promise<void>;
  const outgoing: unknown[] = [];
  async function mount() {
    dom?.window.close();
    dom = new JSDOM(host.webview.html, { runScripts: "outside-only" });
    documents.push(dom);
    Object.defineProperty(dom.window, "acquireVsCodeApi", {
      value: () => ({ postMessage: (message: unknown) => {
        outgoing.push(message);
        pending = host.__receive(message);
      } }),
    });
    dom.window.eval(bundle);
    await pending;
    const document = dom.window.document;
    const find = <T extends HTMLElement = HTMLElement>(selector: string) => document.querySelector<T>(selector)!;
    const text = (selector: string) => find(selector).textContent;
    const click = (selector: string): Promise<void> => {
      const sent = outgoing.length;
      find<HTMLButtonElement>(selector).click();
      expect(outgoing).toHaveLength(sent + 1);
      return pending;
    };
    const value = (selector: string, input: string) => {find<HTMLInputElement>(selector).value = input;};
    const scope = (project = fixture.project) => {
      value("#project", project);
      value("#from", "2026-11-24");
      value("#until", "2026-11-25");
      value("#timezone", "UTC");
    };
    const search = (query: string) => {value("#query", query); return click("#search");};
    return { find, text, click, value, scope, search };
  }
  const send = (action: object) => {
    const { instance, revision } = host.webview.__posted.at(-1) as ProjectSearchView;
    return host.__receive({ instance, revision, ...action });
  };
  return { panel, host, fetch, store, trust: shared.workspaceTrust, mount, outgoing, send, view: await mount() };
}

function holdResponse() {
  let respond!: (response: Response) => void;
  const response = new Promise<Response>(resolve => {respond = resolve;});
  return { response, respond };
}

it("loads an explicitly selected Jira scope and renders exact and text matches with their original wording", async () => {
  const { view, fetch, panel, host, mount } = await open();
  await vi.waitFor(() => expect(view.text("#account")).toBe("r•••@e•••"));
  expect(view.text("#site")).toBe(fixture.site);
  expect(view.text("#fields")).toBe("summary, description, updated, labels, components");
  expect(view.find<HTMLInputElement>("#timezone").value).toBe(Intl.DateTimeFormat().resolvedOptions().timeZone);
  expect(view.text("#timezone-note")).toContain("match your Jira profile");
  expect(view.find<HTMLInputElement>("#project").required).toBe(true);
  panel.open();
  expect(windowStub.__webviewPanels).toHaveLength(1);
  expect(host.__revealCount).toBe(1);
  expect(fetch).not.toHaveBeenCalled();

  fetch.mockResolvedValueOnce(Response.json({ issues: rows.slice(0, 1), nextPageToken: "later" }));
  fetch.mockResolvedValueOnce(Response.json({ issues: rows.slice(1), isLast: true }));
  view.scope();
  await view.click("#download");
  expect(fetch).toHaveBeenCalledTimes(2);
  for (const [index, [url, init]] of fetch.mock.calls.entries()) {
    expect(url).toBe(`https://${fixture.site}/rest/api/3/search/jql`);
    expect(init).toMatchObject({ method: "POST", redirect: "error" });
    expect(JSON.parse(String(init?.body))).toEqual({
      jql: 'project = "SHOP" AND updated >= "2026-11-24" AND updated < "2026-11-25" ORDER BY key ASC',
      fields: ["summary", "description", "updated", "labels", "components"], maxResults: 25,
      ...(index === 1 && { nextPageToken: "later" }),
    });
  }
  expect(view.text("#snapshot")).toContain("SHOP · 2026-11-24 to 2026-11-25 (exclusive), UTC · 3 issues, 4 criteria · Complete · Captured");
  expect(view.find<HTMLTimeElement>("#snapshot time").dateTime).toMatch(/^\d{4}-\d\d-\d\dT/);
  await view.search("SHOP-143 AC2 receipt");
  expect(view.text(".project-result:first-child h3")).toBe("SHOP-143 · Return an order");
  expect(view.text(".project-result:first-child .workspace-status")).toContain("Exact criterion match");
  expect(view.text(".project-result:first-child pre")).toBe("AC2- The shop must send the original receipt.");
  expect(view.text(".project-result:nth-child(2) .workspace-status")).toContain("Text match");
  expect(view.text(".project-result:nth-child(2) pre")).toBe("AC2- The bank must issue a receipt after approval.");
  await view.search("SHOP-142");
  expect(view.text(".project-result:first-child .workspace-status")).toContain("Exact issue match");
  expect(view.text(".project-result:first-child pre")).toContain("above USD 5,000");
  await view.search("weekly review backlog");
  expect(view.text("#results")).toContain("Show the weekly review backlog.");
  expect(view.find("#results").querySelector("a")).toBeNull();
  const reopened = await mount();
  expect(reopened.find<HTMLInputElement>("#query").value).toBe("weekly review backlog");
  expect(reopened.text("#results")).toContain("Show the weekly review backlog.");
  expect(fetch).toHaveBeenCalledTimes(2);
  expect(JSON.stringify(host.webview.__posted)).not.toContain(email);
  expect(JSON.stringify(host.webview.__posted)).not.toContain(token);
});

it("pages stable local matches without requesting additional Jira pages", async () => {
  const { view, fetch } = await open();
  await vi.waitFor(() => expect(view.find<HTMLButtonElement>("#download").disabled).toBe(false));
  const issues = Array.from({ length: 51 }, (_, index) => ({
    id: String(20000 + index), key: `SHOP-${200 + index}`,
    fields: { summary: "Check a shared payout", description: null, updated },
  }));
  fetch.mockResolvedValueOnce(Response.json({ issues: issues.slice(0, 25), nextPageToken: "second" }));
  fetch.mockResolvedValueOnce(Response.json({ issues: issues.slice(25, 50), nextPageToken: "third" }));
  fetch.mockResolvedValueOnce(Response.json({ issues: issues.slice(50), isLast: true }));
  view.scope();
  await view.click("#download");
  await view.search("shared payout");
  expect(view.text("#result-count")).toBe("51 matches");
  expect(view.text("#page")).toBe("Page 1 of 2");
  expect(view.text(".project-result:first-child h3")).toContain("SHOP-200");
  expect(view.text(".project-result:last-child h3")).toContain("SHOP-249");
  await view.click("#next");
  expect(view.text("#page")).toBe("Page 2 of 2");
  expect(view.text(".project-result:first-child h3")).toContain("SHOP-250");
  expect(view.find<HTMLButtonElement>("#next").disabled).toBe(true);
  await view.click("#previous");
  expect(view.text(".project-result:first-child h3")).toContain("SHOP-200");
  expect(fetch).toHaveBeenCalledTimes(3);
});

it("paints searchable text with an explicit incomplete description notice", async () => {
  const { view, fetch, host } = await open();
  await vi.waitFor(() => expect(view.find<HTMLButtonElement>("#download").disabled).toBe(false));
  const first = rows[0]!;
  const description = { type: "doc", content: [{ type: "paragraph", content: [
    { type: "text", text: "Manual remittance reviewer " },
    { type: "text", text: email, marks: [{ type: "link", attrs: { href: `mailto:${email}` } }] },
  ] }] };
  fetch.mockResolvedValueOnce(Response.json({ ...all, issues: [{ ...first, fields: { ...first.fields, description } }, ...rows.slice(1)] }));
  view.scope();
  await view.click("#download");
  await view.search("remittance reviewer");
  expect(view.text(".project-result h3")).toContain("SHOP-142");
  expect(view.text(".project-result pre")).toBe(`Manual remittance reviewer ${email}`);
  expect(view.text(".project-result .workspace-status")).toContain("Description incomplete");
  expect(view.find(".project-result").querySelector("a")).toBeNull();
  expect(JSON.stringify(host.webview.__posted)).not.toContain(token);
  await view.search("SHOP-143 AC2");
  expect(view.text(".project-result pre")).toBe("AC2- The shop must send the original receipt.");
  expect(view.text(".project-result .workspace-status")).not.toContain("Description incomplete");
});

it("clears earlier matches when a search is rejected and keeps the input available to edit", async () => {
  const { view, fetch, host } = await open();
  await vi.waitFor(() => expect(view.find<HTMLButtonElement>("#download").disabled).toBe(false));
  fetch.mockResolvedValueOnce(Response.json(all));
  view.scope();
  await view.click("#download");
  const tooBroad = Array.from({ length: 101 }, (_, index) => `term${index}`).join(" ");
  for (const [query, error] of [[token, "without Jira credentials"],
    [jiraBasicAuthHeader({ email, token }), "without Jira credentials"], [tooBroad, "Narrow your search"]] as const) {
    await view.search("SHOP-143 AC2");
    expect(view.text("#results")).toContain("original receipt");
    expect(view.text("#result-count")).toBe("1 match");
    const earlierMessages = host.webview.__posted.length;
    await view.search(query);
    expect(view.text("#notice")).toContain(error);
    expect(view.text("#results")).toBe("");
    expect(view.text("#result-count")).toBe("");
    expect(view.find<HTMLInputElement>("#query").value).toBe(query);
    expect(JSON.stringify(host.webview.__posted.slice(earlierMessages))).not.toContain(query);
  }
  await view.search("receipt");
  expect(view.text("#notice")).toBe("");
  expect(view.text("#result-count")).toBe("2 matches");
});

it("refreshes the downloaded scope independently of an edited draft", async () => {
  const { view, fetch } = await open();
  await vi.waitFor(() => expect(view.find<HTMLButtonElement>("#download").disabled).toBe(false));
  fetch.mockResolvedValueOnce(Response.json(all));
  view.scope();
  await view.click("#download");
  await view.search("SHOP-143 AC2");
  const capture = view.find<HTMLTimeElement>("#snapshot time").dateTime;
  const end = holdResponse();
  fetch.mockResolvedValueOnce(Response.json({ issues: rows.slice(0, 1), nextPageToken: "pending" }));
  fetch.mockReturnValueOnce(end.response);
  view.value("#project", "OTHER");
  const refresh = view.click("#refresh");
  await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(3));
  expect(JSON.parse(String(fetch.mock.calls.at(-1)?.[1]?.body)).jql).toContain('project = "SHOP"');
  expect(view.text("#snapshot")).toContain("Refreshing");
  expect(view.text("#results")).toContain("original receipt");
  await view.click("#cancel");
  end.respond(Response.json({ issues: [], isLast: true }));
  await refresh;
  expect(view.text("#snapshot")).toContain("3 issues, 4 criteria · Stale");
  expect(view.find<HTMLTimeElement>("#snapshot time").dateTime).toBe(capture);
  expect(view.text("#notice")).toContain("Jira download cancelled");
  expect(view.text("#results")).toContain("original receipt");
});

it("retains the old scope when a replacement stops and switches only after a different project completes", async () => {
  const { view, fetch } = await open();
  await vi.waitFor(() => expect(view.find<HTMLButtonElement>("#download").disabled).toBe(false));
  fetch.mockResolvedValueOnce(Response.json(all));
  view.scope();
  await view.click("#download");
  await view.search("SHOP-143 AC2");
  const capture = view.find<HTMLTimeElement>("#snapshot time").dateTime;

  view.value("#from", "2026-11-23");
  const end = holdResponse();
  fetch.mockResolvedValueOnce(Response.json({
    issues: [{ id: "10009", key: "SHOP-199", fields: { summary: "Partial replacement", description: null, updated } }],
    nextPageToken: "pending",
  }));
  fetch.mockReturnValueOnce(end.response);
  const cancelled = view.click("#download");
  await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(3));
  expect(JSON.parse(String(fetch.mock.calls.at(-1)?.[1]?.body)).jql).toContain('updated >= "2026-11-23"');
  expect(view.text("#notice")).toContain("Downloading a new Jira scope");
  expect(view.text("#snapshot")).toContain("SHOP · 2026-11-24 to 2026-11-25 (exclusive), UTC · 3 issues, 4 criteria · Complete");
  expect(view.text("#results")).toContain("original receipt");
  await view.click("#cancel");
  end.respond(Response.json({ issues: [], isLast: true }));
  await cancelled;
  expect(view.text("#snapshot")).toContain("SHOP · 2026-11-24 to 2026-11-25 (exclusive), UTC · 3 issues, 4 criteria · Stale");
  expect(view.find<HTMLTimeElement>("#snapshot time").dateTime).toBe(capture);
  expect(view.text("#notice")).toContain("Jira download cancelled. Showing the last complete snapshot.");
  await view.search("SHOP-199");
  expect(view.text("#result-count")).toBe("No matching issues or criteria.");
  await view.search("SHOP-143 AC2");
  expect(view.text("#results")).toContain("original receipt");

  fetch.mockResolvedValueOnce(new Response(null, { status: 400 }));
  await view.click("#download");
  expect(view.text("#notice")).toMatch(/^Jira download failed\. Jira rejected the request\..* Showing the last complete snapshot\.$/);
  expect(view.text("#results")).toContain("original receipt");

  view.scope("OTHER");
  const replacement = holdResponse();
  fetch.mockReturnValueOnce(replacement.response);
  const download = view.click("#download");
  expect(view.text("#snapshot")).toContain("SHOP · 2026-11-24 to 2026-11-25 (exclusive)");
  expect(view.text("#results")).toContain("original receipt");
  expect(JSON.parse(String(fetch.mock.calls.at(-1)?.[1]?.body)).jql).toContain('project = "OTHER"');
  replacement.respond(Response.json({ isLast: true, issues: [{
    id: "10010", key: "OTHER-10", fields: { summary: "Review replacement records", description: "AC1- Show the new project.", updated },
  }] }));
  await download;
  expect(view.text("#snapshot")).toContain("OTHER · 2026-11-24 to 2026-11-25 (exclusive), UTC · 1 issue, 1 criterion · Complete");
  expect(view.text("#results")).toBe("");
  await view.search("OTHER-10");
  expect(view.text("#results")).toContain("AC1- Show the new project.");
  await view.search("SHOP-143 AC2");
  expect(view.text("#result-count")).toBe("No matching issues or criteria.");

  fetch.mockResolvedValueOnce(Response.json({ issues: [], isLast: true }));
  await view.click("#download");
  expect(view.text("#snapshot")).toContain("0 issues, 0 criteria · Complete");
  expect(view.text("#result-count")).toBe("No issues in the selected scope.");
});

it("drops the old page on account rotation and ignores old browser actions and a late Jira response", async () => {
  const { view, fetch, host, store, mount, outgoing } = await open();
  await vi.waitFor(() => expect(view.find<HTMLButtonElement>("#download").disabled).toBe(false));
  fetch.mockResolvedValueOnce(Response.json(all));
  view.scope();
  await view.click("#download");
  await view.search("SHOP-143 AC2");
  expect(view.text("#results")).toContain("original receipt");

  const previousDocument = host.webview.html;
  const end = holdResponse();
  fetch.mockReturnValueOnce(end.response);
  view.value("#project", "OTHER");
  const download = view.click("#download");
  const oldDownload = outgoing.at(-1);
  await store.setJiraCredentials(fixture.site, "alternate@example.invalid", "alternate-jira-token");
  expect(host.webview.html).not.toBe(previousDocument);
  const nextView = await mount();
  await vi.waitFor(() => expect(nextView.text("#account")).toBe("a•••@e•••"));
  expect(nextView.find("#snapshot-panel").hidden).toBe(true);
  expect(nextView.text("#results")).toBe("");
  expect(fetch.mock.calls.at(-1)?.[1]?.signal?.aborted).toBe(true);
  await host.__receive(oldDownload);
  end.respond(Response.json(all));
  await download;
  expect(nextView.text("#results")).toBe("");
  expect(fetch).toHaveBeenCalledTimes(2);
  fetch.mockResolvedValueOnce(Response.json({ isLast: true, issues: [{
    id: "10004", key: "SHOP-145", fields: { summary: "Review alternate payouts", description: "AC1- Show alternate records.", updated },
  }] }));
  nextView.scope();
  await nextView.click("#download");
  expect(new Headers(fetch.mock.calls.at(-1)?.[1]?.headers).get("Authorization")).toBe(jiraBasicAuthHeader({
    email: "alternate@example.invalid", token: "alternate-jira-token",
  }));
  expect(nextView.text("#snapshot")).toContain("1 issue, 1 criterion · Complete");
  await nextView.search("SHOP-145");
  expect(nextView.text(".project-result:first-child h3")).toBe("SHOP-145 · Review alternate payouts");
  expect(nextView.text("#results")).not.toContain("original receipt");
  expect(JSON.stringify(host.webview.__posted)).not.toMatch(/@example\.invalid|private-jira-token|alternate-jira-token/);
});

it.each([401, 403, "trust"] as const)("removes old snapshot data on Jira %s", async reason => {
  const { view, fetch, host, mount, trust } = await open();
  await vi.waitFor(() => expect(view.find<HTMLButtonElement>("#download").disabled).toBe(false));
  fetch.mockResolvedValueOnce(Response.json(all));
  view.scope();
  await view.click("#download");
  await view.search("SHOP-143 AC2");
  expect(view.text("#results")).toContain("original receipt");
  const previousDocument = host.webview.html;
  if (reason === "trust") {await trust.dispose();}
  else {
    fetch.mockResolvedValueOnce(new Response(null, { status: reason }));
    if (reason === 403) {view.value("#from", "2026-11-23");}
    await view.click(reason === 403 ? "#download" : "#refresh");
  }
  expect(host.webview.html).not.toBe(previousDocument);
  const reset = await mount();
  expect(reset.find("#snapshot-panel").hidden).toBe(true);
  expect(reset.text("#results")).toBe("");
  expect(reset.text("#notice")).toContain(reason === "trust" ? "Trust this workspace" : "Jira refused access");
});

it("clears results when the idle search index is lost and refreshes the saved scope", async () => {
  const lost = new AbortController();
  let builds = 0;
  const { view, fetch, host, send } = await open({
    buildIndex: async (issues, signal) => {
      const index = await inline(issues, signal);
      return ++builds === 1 ? { ...index, signal: lost.signal } : index;
    },
  });
  await vi.waitFor(() => expect(view.find<HTMLButtonElement>("#download").disabled).toBe(false));
  fetch.mockResolvedValueOnce(Response.json(all));
  view.scope();
  await view.click("#download");
  await view.search("SHOP-143 AC2");
  expect(view.text("#results")).toContain("original receipt");
  lost.abort(new Error("private worker details"));
  expect(view.text("#snapshot")).toBe("");
  expect(view.text("#results")).toBe("");
  expect(view.text("#notice")).toContain("search index for SHOP (2026-11-24 to 2026-11-25, exclusive, UTC) is unavailable");
  expect(JSON.stringify(host.webview.__posted)).not.toContain("private worker details");
  await send({ type: "search", query: "receipt" });
  expect(view.text("#notice")).toContain("Refresh the downloaded scope");
  expect(view.find<HTMLButtonElement>("#refresh").hidden).toBe(false);
  view.value("#project", "OTHER");
  fetch.mockResolvedValueOnce(Response.json(all));
  await view.click("#refresh");
  expect(JSON.parse(String(fetch.mock.calls.at(-1)?.[1]?.body)).jql).toContain('project = "SHOP"');
  expect(view.text("#snapshot")).toContain("3 issues, 4 criteria · Complete");
  await view.search("SHOP-143 AC2");
  expect(view.text("#results")).toContain("original receipt");
});

it("shows a missing saved account in the scope form without querying Jira", async () => {
  const { view, fetch, send } = await open({ saved: false });
  await vi.waitFor(() => expect(view.text("#account")).toBe("No saved Jira account"));
  expect(view.find<HTMLButtonElement>("#download").disabled).toBe(true);
  expect(view.text("#notice")).toBe("Set up Jira Cloud in Connections.");
  await send({ type: "download", project: "SHOP", from: "2026-11-24", until: "2026-11-25", timeZone: "UTC" });
  expect(fetch).not.toHaveBeenCalled();
});

it("updates the scope form when Jira is configured and reports a secure storage failure without remote reads", async () => {
  const changes = new vscode.EventEmitter<vscode.ConfigurationChangeEvent>();
  vi.spyOn(vscode.workspace, "onDidChangeConfiguration").mockImplementation(changes.event);
  let site = "";
  const { view, host, fetch, mount } = await open({
    site: "",
    beforeOpen(store, shared) {
      vi.spyOn(shared.config, "xraySiteUrl", "get").mockImplementation(() => site);
      vi.spyOn(store, "getJiraCredentials").mockRejectedValueOnce(new Error("private storage details"));
    },
  });
  expect(view.text("#site")).toBe("No saved Jira site");
  expect(view.text("#notice")).toBe("Set up Jira Cloud in Connections.");
  const previousDocument = host.webview.html;
  changes.fire({ affectsConfiguration: setting => setting === "playwrightBddRunner.other" });
  expect(host.webview.html).toBe(previousDocument);

  site = fixture.site;
  const jiraChanges = { affectsConfiguration: (setting: string) => setting === "playwrightBddRunner.xray.siteUrl" };
  changes.fire(jiraChanges);
  const unavailable = await mount();
  expect(unavailable.text("#site")).toBe(fixture.site);
  expect(unavailable.text("#notice")).toContain("Could not read the saved Jira connection");
  expect(unavailable.find<HTMLButtonElement>("#download").disabled).toBe(true);
  expect(JSON.stringify(host.webview.__posted)).not.toContain("private storage details");
  changes.fire(jiraChanges);
  const recovered = await mount();
  await vi.waitFor(() => expect(recovered.text("#account")).toBe("r•••@e•••"));
  expect(recovered.find<HTMLButtonElement>("#download").disabled).toBe(false);
  expect(fetch).not.toHaveBeenCalled();
});

it("keeps Jira reads behind workspace trust and a valid scope action", async () => {
  const grants = new vscode.EventEmitter<void>();
  vi.spyOn(vscode.workspace, "onDidGrantWorkspaceTrust").mockImplementation(grants.event);
  let trusted = false;
  const { view, panel, fetch, host, mount, send } = await open({
    beforeOpen(_store, shared) {
      vi.spyOn(shared.workspaceTrust, "available", "get").mockImplementation(() => trusted);
    },
  });
  const download = { type: "download", project: "SHOP", from: "2026-11-24", until: "2026-11-25", timeZone: "UTC" };
  expect(view.text("#notice")).toContain("Trust this workspace");
  await send(download);
  expect(fetch).not.toHaveBeenCalled();

  trusted = true;
  grants.fire();
  const ready = await mount();
  await vi.waitFor(() => expect(ready.text("#account")).toBe("r•••@e•••"));
  await host.__receive(null);
  await send({ type: "download", project: "SHOP" });
  await send({ ...download, unexpected: "field" });
  await send({ type: "unrecognized" });
  expect(fetch).not.toHaveBeenCalled();
  ready.scope();
  ready.value("#until", "2026-11-24");
  await ready.click("#download");
  expect(ready.text("#notice")).toContain("a valid date range");
  expect(fetch).not.toHaveBeenCalled();

  ready.scope();
  fetch.mockResolvedValueOnce(Response.json(all));
  await ready.click("#download");
  await ready.search("unfindableword");
  expect(ready.text("#result-count")).toBe("No matching issues or criteria.");
  await ready.search("SHOP-143 AC2");
  expect(ready.text("#results")).toContain("original receipt");
  trusted = false;
  panel.open();
  const blocked = await mount();
  expect(blocked.text("#notice")).toContain("Trust this workspace");
  expect(blocked.text("#results")).toBe("");
});

it("names the cause of a failed download and logs only the failure kind and issue key", async () => {
  const [first] = rows;
  const page = (fields: object) => Response.json({ isLast: true, issues: [{ ...first, fields: { ...first!.fields, ...fields } }] });
  const logged: string[] = [];
  let buildFails = false;
  const { view, fetch, host } = await open({
    beforeOpen: (_, shared) => {
      vi.spyOn(shared.logger, "warn").mockImplementation((...entry) => {logged.push(JSON.stringify(entry));});
    },
    buildIndex: async (issues, signal) => {
      if (buildFails) {throw new Error("private worker details");}
      return inline(issues, signal);
    },
  });
  await vi.waitFor(() => expect(view.find<HTMLButtonElement>("#download").disabled).toBe(false));
  view.scope();
  const cases: [Response, string, string[]][] = [
    [new Response("private refusal details", { status: 400 }), "Jira rejected the request", ['"refused"']],
    [Response.json({ issues: "private body" }), "incomplete or invalid page", ['"response"']],
    [new Response("x".repeat(16 * 1024 * 1024 + 1)), "16 MiB or 1,000 pages", ['"download-limit"']],
    [page({ summary: null }), "Jira returned SHOP-142 with missing, oversized or duplicate data", ['"issue"', '"SHOP-142"']],
    [page({ updated: "2026-10-01T00:00:00.000Z" }), "SHOP-142 was updated outside", ['"revision"', '"SHOP-142"']],
    [page({ description: `Use ${token}` }), "SHOP-142 contains the saved Jira token", ['"private-data"', '"SHOP-142"']],
    [page({ description: Array.from({ length: 200 }, (_, i) => `AC${i}- Rule`).join("\n") }), "search index could not be built", ['"index"']],
  ];
  for (const [response, notice, log] of cases) {
    buildFails = log[0] === '"index"';
    logged.length = 0;
    fetch.mockResolvedValueOnce(response);
    await view.click("#download");
    expect(view.text("#notice")).toContain(notice);
    expect(view.text("#notice")).toContain("No complete snapshot is available.");
    const entry = logged.find(line => line.includes("Jira project download failed"));
    for (const part of log) {expect(entry).toContain(part);}
    expect(logged.join()).not.toMatch(/private-jira-token|private (?:refusal|body|worker)|reader@|Basic /);
  }
  expect(JSON.stringify(host.webview.__posted)).not.toMatch(/private-jira-token|private (?:refusal|body|worker)|reader@/);
});

it("reads task list criteria, mentions and emoji and accepts the account email as a search", async () => {
  const { view, fetch, host } = await open();
  await vi.waitFor(() => expect(view.find<HTMLButtonElement>("#download").disabled).toBe(false));
  const text = (value: string) => ({ type: "text", text: value });
  const issue = (id: string, description: unknown) => ({ id, key: `SHOP-${id}`, fields: { summary: "Order", description, updated } });
  const task = { type: "taskItem", attrs: { state: "TODO" }, content: [text("AC2: The bank must log quokka refunds.")] };
  const people = [text("Ask "), { type: "mention", attrs: { id: "abc", text: "@Wombat" } }, text(" "),
    { type: "emoji", attrs: { shortName: ":ferret:" } }, text("until"), { type: "status", attrs: { text: "BLOCKED" } }, text(`at ${email}`)];
  fetch.mockResolvedValueOnce(Response.json({ isLast: true, issues: [
    issue("1", { type: "doc", content: [{ type: "paragraph", content: [text("AC1: Review payouts.")] }, { type: "taskList", content: [task] }] }),
    issue("2", { type: "doc", content: [{ type: "paragraph", content: people }] }),
    issue("3", { type: "doc" }),
  ] }));
  view.scope();
  await view.click("#download");
  expect(view.text("#notice")).toBe("");
  expect(view.text("#snapshot")).toContain("3 issues, 2 criteria · Complete");
  await view.search("quokka");
  expect(view.text(".project-result pre")).toBe("AC2: The bank must log quokka refunds.");
  for (const query of ["wombat", "ferret", "until", "blocked", email]) {
    await view.search(query);
    expect(view.text("#notice")).toBe("");
    expect(view.text(".project-result h3")).toContain("SHOP-2");
    expect(view.text(".project-result pre")).toBe(`Ask @Wombat :ferret: until BLOCKED at ${email}`);
    expect(view.text(".project-result .workspace-status")).not.toContain("incomplete");
  }
  expect(JSON.stringify(host.webview.__posted)).not.toContain(token);
});

it("counts issues with unread description content in the notice until a complete download replaces them", async () => {
  const { view, fetch } = await open();
  await vi.waitFor(() => expect(view.find<HTMLButtonElement>("#download").disabled).toBe(false));
  const image = { type: "doc", content: [{ type: "mediaSingle", content: [{ type: "media", attrs: { id: "x", type: "file" } }] }] };
  const damaged = (count: number) => Response.json({ ...all, issues: rows.map((row, index) =>
    index < count ? { ...row, fields: { ...row.fields, description: image } } : row) });
  view.scope();
  fetch.mockResolvedValueOnce(damaged(2));
  await view.click("#download");
  expect(view.text("#notice")).toContain("2 issues have description content that could not be read in full.");
  await view.search("backlog");
  expect(view.text("#notice")).toContain("2 issues have");
  fetch.mockResolvedValueOnce(damaged(1));
  await view.click("#refresh");
  expect(view.text("#notice")).toContain("1 issue has description content");
  fetch.mockResolvedValueOnce(Response.json(all));
  await view.click("#refresh");
  expect(view.text("#notice")).toBe("");
});

async function openWithToken(saved: string) {
  const logged: string[] = [];
  const page = await open({
    saved: false,
    beforeOpen(store, shared) {
      vi.spyOn(store, "getJiraCredentials").mockResolvedValue({ email, token: saved });
      for (const level of ["debug", "info", "warn", "error"] as const) {
        vi.spyOn(shared.logger, level).mockImplementation((...entry) => {logged.push(JSON.stringify(entry));});
      }
    },
  });
  await vi.waitFor(() => expect(page.view.find<HTMLButtonElement>("#download").disabled).toBe(false));
  return { ...page, logged };
}

it.each(["PRIVATE-JIRA-TOKEN", "Private-Jira-Token"])("refuses the saved token %s as a project before contacting Jira", async saved => {
  const { view, fetch, host, logged } = await openWithToken(saved);
  fetch.mockImplementation(async () => Response.json(all));
  view.scope(saved);
  await view.click("#download");
  expect(fetch).not.toHaveBeenCalled();
  expect(view.text("#notice")).toBe("Enter a project key without Jira credentials.");
  view.scope();
  await view.click("#download");
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(view.text("#snapshot")).toContain("3 issues, 4 criteria · Complete");
  expect(`${logged.join()}${JSON.stringify(host.webview.__posted)}`.toLowerCase()).not.toContain(saved.toLowerCase());
});

describe("with a 192-character saved token", () => {
  const longToken = `ATATT3xFfGF0ab3De6gH9jk2Mn5Pq8St1Vw4_-Yz7Rb${"Kd8wQ3nXe5".repeat(15)}`.slice(0, 192);
  const piece = longToken.slice(0, 64);
  const refused = "without Jira credentials.";

  it.each([
    ["the first 64 characters in upper case", piece.toUpperCase()], ["the first 64 characters", piece],
    ["16 characters from the middle", longToken.slice(9, 25)],
  ])("refuses %s as a project and as a search", async (_, value) => {
    const { view, fetch, host, logged } = await openWithToken(longToken);
    fetch.mockImplementation(async () => Response.json(all));
    view.scope(value);
    await view.click("#download");
    expect(fetch).not.toHaveBeenCalled();
    expect(view.text("#notice")).toBe(`Enter a project key ${refused}`);
    view.scope();
    await view.click("#download");
    await view.search(value);
    expect(view.text("#notice")).toBe(`Enter search terms ${refused}`);
    expect(`${logged.join()}${JSON.stringify(host.webview.__posted)}`.toLowerCase()).not.toContain(value.toLowerCase());
  });

  it("accepts a 15-character piece and the account email as searches", async () => {
    const { view, fetch } = await openWithToken(longToken);
    fetch.mockResolvedValueOnce(Response.json(all));
    view.scope();
    await view.click("#download");
    for (const query of [longToken.slice(9, 24), email]) {
      await view.search(query);
      expect(view.text("#notice")).toBe("");
      expect(view.text("#result-count")).toBe("No matching issues or criteria.");
    }
  });
});

it.each(["JIRA", "TOKEN", "reader", "shop", "  shop  ", "cmVhZGVy", "AB-CD9"])("downloads the ordinary project '%s'", async typed => {
  const { view, fetch } = await openWithToken("Private-Jira-Token");
  fetch.mockResolvedValueOnce(Response.json({ isLast: true, issues: [] }));
  view.scope(typed);
  await view.click("#download");
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(view.text("#snapshot")).toContain(`${typed.trim().toUpperCase()} · `);
});

it("keeps an exact criterion match when a title or caption repeats its number", async () => {
  const { view, fetch } = await open();
  await vi.waitFor(() => expect(view.find<HTMLButtonElement>("#download").disabled).toBe(false));
  const line = (text: string) => ({ type: "paragraph", content: [{ type: "text", text }] });
  const caption = { type: "mediaSingle", content: [{ type: "media", attrs: {} }, { type: "caption", content: [{ type: "text", text: "AC-1: evidence" }] }] };
  const table = { type: "table", content: [{ type: "tableRow", content: [{ type: "tableCell", content: [caption] }] }] };
  const rule = line("AC-1: Refund the order");
  const documents = [[rule, caption], [caption, rule], [{ type: "expand", attrs: { title: "Log" }, content: [caption] }, rule], [table, rule],
    [rule, line("AC-2: Ship the order"), caption, line("Unless exempt")], [{ type: "expand", attrs: { title: "AC-1: Refund" }, content: [rule] }]];
  fetch.mockResolvedValueOnce(Response.json({ isLast: true, issues: documents.map((content, i) => (
    { id: String(i + 1), key: `SHOP-${i + 1}`, fields: { summary: "Order", description: { type: "doc", content }, updated } })) }));
  view.scope();
  await view.click("#download");
  for (const index of documents.keys()) {
    await view.search(`SHOP-${index + 1} AC-1`);
    expect(view.text("#result-count")).toBe("1 match");
    expect(view.text(".project-result .workspace-status")).toContain("Exact criterion match");
    expect(view.text(".project-result pre")).toMatch(/^AC-1: Refund the order/);
  }
  await view.search("SHOP-5 AC-2");
  expect(view.text(".project-result pre")).toMatch(/^AC-2: Ship the order\s+AC-1: evidence\nUnless exempt$/);
  await view.search("evidence");
  expect(view.text("#result-count")).toBe("5 matches");
});

it("withholds an issue key that matches the saved token", async () => {
  const { view, fetch, host, logged } = await openWithToken("Shop-142");
  const row = (fields: object) => Response.json({ isLast: true, issues: [{ ...rows[0], fields: { ...rows[0]!.fields, ...fields } }] });
  const cases: [Response, string][] = [
    [row({ summary: null }), "Jira returned an issue with missing, oversized or duplicate data."],
    [row({ updated: "2026-10-01T00:00:00.000Z" }), "An issue was updated outside the selected dates."],
    [row({}), "An issue contains the saved Jira token or its encoded form."],
  ];
  view.scope();
  for (const [response, notice] of cases) {
    fetch.mockResolvedValueOnce(response);
    await view.click("#download");
    expect(view.text("#notice")).toContain(`Jira download failed. ${notice}`);
  }
  expect(logged.filter(line => line.includes("Jira project download failed"))).toHaveLength(3);
  expect(`${logged.join()}${JSON.stringify(host.webview.__posted)}`.toLowerCase()).not.toContain("shop-142");
});

it("names a record without a usable key as an issue", async () => {
  const { view, fetch } = await open();
  await vi.waitFor(() => expect(view.find<HTMLButtonElement>("#download").disabled).toBe(false));
  view.scope();
  fetch.mockResolvedValueOnce(Response.json({ isLast: true, issues: [{ ...rows[0], key: "OTHER-1" }] }));
  await view.click("#download");
  expect(view.text("#notice")).toContain("Jira download failed. Jira returned an issue with missing, oversized or duplicate data.");
});

const pageOf = (page: number, size: number, description: string) => Response.json({
  nextPageToken: String(page),
  issues: Array.from({ length: size }, (_, index) => {
    const number = String(page * size + index + 1);
    return { id: number, key: `SHOP-${number}`, fields: { summary: "Order", description, updated } };
  }),
});
const twoHundredRules = Array.from({ length: 200 }, (_, index) => `AC${index}- Rule`).join("\n");

it.each<[string, string, (page: number) => Response, string]>([
  ["Jira is unreachable", "unreachable", () => {throw new TypeError("private network details");},
    "Could not reach Jira. Check your network connection."],
  ["Jira keeps limiting the rate", "unavailable", () => new Response("private body", { status: 429 }),
    "Jira rate-limited the request (HTTP 429): try again later."],
  ["Jira asks for a long wait", "unavailable", () => new Response("private body", { status: 429, headers: { "retry-after": "180" } }),
    "Jira rate-limited the request (HTTP 429): try again in 3 minutes."],
  ["Jira keeps failing", "unavailable", () => new Response("private body", { status: 503 }),
    "Jira is temporarily unavailable (HTTP 503): try again later."],
  ["one page is too large", "download-limit", () => new Response("x".repeat(16 * 1024 * 1024 + 1)),
    "The scope exceeds the download limit of 16 MiB or 1,000 pages. Choose a shorter date range."],
  ["the download is too large", "download-limit", page => new Response(JSON.stringify({ issues: [], nextPageToken: String(page) }).padEnd(250_000)),
    "The scope exceeds the download limit of 16 MiB or 1,000 pages. Choose a shorter date range."],
  ["there are too many criteria", "record-limit", page => pageOf(page, 25, twoHundredRules),
    "The scope exceeds 10,000 issues or 50,000 criteria. Choose a shorter date range."],
  ["there are too many terms", "term-limit", page => pageOf(page, 3, "a ".repeat(32_000)),
    "The scope exceeds the search index limit of 1,000,000 terms or 100,000 distinct terms. Choose a shorter date range."],
])("explains in the panel that %s", async (_, kind, respond, notice) => {
  vi.spyOn(Math, "random").mockReturnValue(0);
  const { view, fetch, logged } = await openWithToken(token);
  let page = 0;
  fetch.mockImplementation(async () => respond(++page));
  view.scope();
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    const download = view.click("#download");
    await vi.advanceTimersByTimeAsync(5_000);
    await download;
  } finally {vi.useRealTimers();}
  expect(view.text("#notice")).toBe(`Jira download failed. ${notice} No complete snapshot is available.`);
  expect(logged.filter(line => line.includes("Jira project download failed")))
    .toEqual([JSON.stringify(["Jira project download failed", { failure: kind, project: "SHOP" }])]);
}, 30_000);
