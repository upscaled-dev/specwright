import { JSDOM } from "jsdom";
import { expect, it } from "vitest";
import * as vscode from "vscode";
import { renderStoryDocument } from "../../stories/story-document";
import type { StoryAction, StoryLinkForm, StoryRow, StoryView } from "../../webview/story-protocol";
import { browserClientCode } from "./helpers/browser-client-bundle.mjs";

const uri = vscode.Uri.file("/specwright");
const story = { key: "SHOP-142", title: "Card payments", total: 4, passed: 1, failed: 1, criteria: 2, unmapped: 1 };
const pending = { key: "SHOP-144", total: 0, passed: 0, failed: 0, criteria: 0, unmapped: 0 };
const decline = { key: story.key, id: "SHOP-143", label: "Declined card", total: 2, passed: 1, failed: 1 };
const gap = { key: story.key, id: "AC-FUNDS", label: "Insufficient funds", total: 0, passed: 0, failed: 0 };
const visa: StoryRow = { id: 14, name: "Decline <strong>expired Visa</strong>", source: "features/card.feature:16",
  tags: ["@REQ_SHOP-142"], criteria: [decline.id], status: "Failed", selected: false, failure: "SHOP-305" };
const mastercard: StoryRow = { id: 15, name: "Decline Mastercard", source: "features/card.feature:17",
  tags: [], criteria: [decline.id], status: "Passed", selected: false };
const amex: StoryRow = { id: 16, name: "Decline Amex", source: "features/card.feature:18",
  tags: [], criteria: [], status: "No result", selected: false };
const outline: StoryRow = { id: 17, name: "Decline card outline", source: "features/card.feature:10",
  tags: [], criteria: [], status: "Not runnable", selected: false };

const base = { query: "", page: 1, pageSize: 2, total: 1, xray: false, busy: false, notice: "" };
const stories = { ...base, view: "stories", revision: 9, stories: [story] } satisfies StoryView;
const detail = { ...base, view: "detail", origin: "stories", revision: 10, total: 4, xray: true, story,
  criteria: [decline, gap], criterion: "", rows: [visa, mastercard], selected: 0,
  jira: true, jiraNotice: "Showing local details." } satisfies StoryView;
const coverage = { ...base, view: "coverage", revision: 11, total: 2, criteria: [decline, gap] } satisfies StoryView;
const scope = { id: 14, label: "Decline expired Visa", description: "features/card.feature:16", detail: "Scenario" };
const form: StoryLinkForm = {
  mode: "story", key: "", fixedStory: false, stories: [story.key], query: "", scopes: [scope], scopeId: -1,
  page: 1, pages: 2, target: "", criteria: [], selected: [], local: false, localId: "", jira: false, hint: "",
  tags: [], preview: 5, error: "", saving: false,
};

async function mount() {
  const bundle = await browserClientCode("story-explorer");
  const webview = { asWebviewUri: (resource: vscode.Uri) => resource } as vscode.Webview;
  const dom = new JSDOM(renderStoryDocument(webview, uri), { runScripts: "outside-only" });
  const { document } = dom.window;
  const posted: unknown[] = [];
  Object.defineProperty(dom.window, "acquireVsCodeApi", {
    value: () => ({ postMessage: (message: unknown) => posted.push(message) }),
  });
  dom.window.eval(bundle);
  const find = <T extends HTMLElement = HTMLElement>(selector: string): T => document.querySelector<T>(selector)!;
  const send = (data: StoryView | null): void => {
    dom.window.dispatchEvent(new dom.window.MessageEvent("message", { data }));
  };
  const change = (selector: string, value: string, event: "input" | "change"): void => {
    const field = find<HTMLInputElement | HTMLSelectElement>(selector);
    field.focus();
    field.value = value;
    field.dispatchEvent(new dom.window.Event(event));
  };
  const action = (selector: string, expected: StoryAction & { revision: number }): void => {
    const count = posted.length;
    find(selector).click();
    expect(posted.slice(count)).toEqual([expected]);
  };
  const keydown = (key: string): void => {
    document.activeElement?.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
  };
  return { document, posted, find, send, change, action, keydown, close: () => dom.window.close() };
}

it("opens a paged search result and restores the named story and its focus on Back", async () => {
  const { document, posted, find, send, change, action, close } = await mount();
  try {
    const script = document.querySelector("script")!;
    expect(script.getAttribute("src")).toBe(vscode.Uri.joinPath(uri, "dist", "story-explorer.js").toString());
    expect(document.querySelector('meta[http-equiv="Content-Security-Policy"]')?.getAttribute("content"))
      .toContain(`script-src 'nonce-${script.nonce}'`);
    send(null);
    expect(find("#results").hidden).toBe(true);
    expect(posted).toEqual([{ type: "ready" }]);

    send({ ...stories, total: 0, stories: [] });
    expect(find("#empty").textContent).toContain("No stories are linked to workspace tests");
    expect(find("#range").textContent).toBe("0 results");
    change("#query", "shop-144", "input");
    expect(posted.at(-1)).toEqual({ type: "search", query: "shop-144", revision: 9 });
    send({ ...stories, query: "shop-144", stories: [pending] });
    expect(find("#rows").textContent).toMatch(/SHOP-144.*No explicit criteria.*No linked tests/);

    change("#query", "decline", "input");
    expect(posted.at(-1)).toEqual({ type: "search", query: "decline", revision: 9 });
    send({ ...stories, query: "shop-144", stories: [pending] });
    expect(find<HTMLInputElement>("#query").value).toBe("decline");
    const refunds = { key: "SHOP-141", title: "Declined refunds", total: 1, passed: 0, failed: 1, criteria: 0, unmapped: 0 };
    send({ ...stories, query: "decline", pageSize: 1, total: 2, stories: [refunds] });
    expect(find("#rows").textContent).toMatch(/SHOP-141.*Declined refunds.*1 failed/);
    expect(find<HTMLButtonElement>("#previous").disabled).toBe(true);
    action("#next", { type: "page", page: 2, revision: 9 });
    const secondPage = { ...stories, query: "decline", page: 2, pageSize: 1, total: 2, stories: [story] };
    send(secondPage);
    expect(find("#range").textContent).toContain("Page 2 of 2");
    expect(find("#rows").textContent).toMatch(/SHOP-142.*Card payments.*1 failed.*1 passed.*2 incomplete/);
    expect(find<HTMLButtonElement>("#next").disabled).toBe(true);
    expect(find("#xray").hidden).toBe(true);
    action('[aria-label="Open story SHOP-142"]', { type: "story", key: "SHOP-142", criterion: "", revision: 9 });

    send(detail);
    expect(find("#heading").textContent).toBe("SHOP-142 · Card payments");
    expect(find("#rows strong").textContent).toBe(visa.name);
    expect(find("#rows strong strong")).toBeNull();
    expect(find("#rows .evidence").textContent).toBe("Failed");
    expect(find("#rows small").textContent).toBe("@REQ_SHOP-142");
    action('[aria-label="Open source features/card.feature:16"]', { type: "source", id: 14, revision: 10 });
    expect(find('[aria-label^="Open failure for"]').textContent).toBe("SHOP-305");
    action('[aria-label^="Open failure for"]', { type: "failure", id: 14, revision: 10 });
    expect(find("#jira-notice").textContent).toBe("Showing local details.");
    action("#jira", { type: "jira", revision: 10 });
    action("#xray", { type: "xray", revision: 10 });
    action("#refresh", { type: "refresh", revision: 10 });
    action("#back", { type: "back", revision: 10 });

    send(secondPage);
    expect(find<HTMLInputElement>("#query").value).toBe("decline");
    expect(find("#range").textContent).toContain("Page 2 of 2");
    expect(document.activeElement).toBe(find('[aria-label="Open story SHOP-142"]'));
    action("#previous", { type: "page", page: 1, revision: 9 });
  } finally {
    close();
  }
});

it("keeps only checked examples selected across result pages and disables execution while busy", async () => {
  const { document, posted, find, send, change, action, close } = await mount();
  const firstCheck = '#rows tr:first-child input[type="checkbox"]';
  const secondCheck = '#rows tr:last-child input[type="checkbox"]';
  try {
    send(detail);
    expect(find<HTMLInputElement>(firstCheck).checked).toBe(false);
    expect(find<HTMLInputElement>(secondCheck).checked).toBe(false);
    expect(find("#selected").textContent).toBe("0 selected");
    expect(find<HTMLButtonElement>("#run").disabled).toBe(true);
    expect(find<HTMLButtonElement>("#clear").disabled).toBe(true);
    find(firstCheck).focus();
    action(firstCheck, { type: "select", id: 14, selected: true, revision: 10 });

    const selected = { ...detail, selected: 1, rows: [{ ...visa, selected: true }, mastercard] };
    send(selected);
    expect(document.activeElement).toBe(find(firstCheck));
    expect(find<HTMLInputElement>(firstCheck).checked).toBe(true);
    expect(find<HTMLInputElement>(secondCheck).checked).toBe(false);
    expect(find("#selected").textContent).toBe("1 selected");
    action("#run", { type: "run", revision: 10 });

    send({ ...selected, busy: true, notice: "Running the selected test…" });
    expect(find("#notice").textContent).toBe("Running the selected test…");
    const before = posted.length;
    for (const selector of ["#run", "#clear", "#jira", "#refresh", "#criterion", firstCheck, secondCheck]) {
      const control = find<HTMLButtonElement | HTMLInputElement | HTMLSelectElement>(selector);
      expect(control.disabled).toBe(true);
      control.click();
    }
    expect(posted).toHaveLength(before);

    send(selected);
    action("#next", { type: "page", page: 2, revision: 10 });
    find('[aria-label="Open source features/card.feature:16"]').focus();
    const table = find("#table-scroll");
    table.scrollTop = 90;
    send({ ...selected, page: 2, rows: [amex, outline] });
    expect(document.activeElement).toBe(table);
    expect(table.scrollTop).toBe(0);
    expect(find("#rows").textContent).toMatch(/Decline Amex.*Story link only.*No result.*Decline card outline.*Not runnable/);
    expect(document.querySelector('[aria-label^="Open failure for"]')).toBeNull();
    expect(find<HTMLInputElement>(firstCheck).checked).toBe(false);
    expect(find<HTMLInputElement>(secondCheck).disabled).toBe(true);
    expect(find("#selected").textContent).toBe("1 selected");
    action("#clear", { type: "clear", revision: 10 });

    send({ ...detail, page: 2, rows: [amex, outline] });
    expect(find("#selected").textContent).toBe("0 selected");
    expect(find<HTMLButtonElement>("#run").disabled).toBe(true);
    change("#query", "discover", "input");
    expect(posted.at(-1)).toEqual({ type: "search", query: "discover", revision: 10 });
    send({ ...detail, query: "discover", total: 0, rows: [] });
    expect(find("#empty").textContent).toBe("No tests match this search.");
  } finally {
    close();
  }
});

it("distinguishes mapped coverage, unmapped criteria, and unavailable Jira details", async () => {
  const { document, posted, find, send, change, action, close } = await mount();
  try {
    send(stories);
    action("#coverage", { type: "coverage", revision: 9 });
    send({ ...coverage, total: 0, criteria: [] });
    expect(find("#heading").textContent).toBe("Coverage");
    expect(find("#empty").textContent).toBe("No explicit acceptance criteria found.");
    expect(find("#coverage").getAttribute("aria-current")).toBe("page");

    change("#query", "address", "input");
    expect(posted.at(-1)).toEqual({ type: "search", query: "address", revision: 11 });
    send({ ...coverage, query: "address", total: 0, criteria: [] });
    expect(find("#empty").textContent).toBe("No explicit criteria match this search.");
    send({ ...coverage, query: "AC-ADDRESS", total: 1,
      criteria: [{ ...decline, id: "AC-ADDRESS", label: "AC-ADDRESS", total: 1, passed: 1, failed: 0 }] });
    expect(find<HTMLInputElement>("#query").value).toBe("AC-ADDRESS");
    expect(find("#rows tr td:nth-child(2)").textContent).toBe("AC-ADDRESS");
    expect(find("#rows").textContent).toContain("1 passed");

    send(coverage);
    expect(find("#rows tr:first-child").textContent).toContain("SHOP-143 · Declined card");
    expect(find("#rows tr:last-child").textContent).toMatch(/Insufficient funds.*Mapping gap/);
    action('[aria-label="Open SHOP-142, AC-FUNDS · Insufficient funds"]',
      { type: "story", key: story.key, criterion: gap.id, revision: 11 });
    send({ ...detail, origin: "coverage", xray: false, jira: false, jiraNotice: "Jira could not be reached." });
    expect(find("#jira").hidden).toBe(true);
    expect(find("#xray").hidden).toBe(true);
    expect(find("#jira-notice").textContent).toBe("Jira could not be reached.");
    expect(find("#rows").textContent).toContain(visa.name);
    change("#criterion", gap.id, "change");
    expect(posted.at(-1)).toEqual({ type: "filter", criterion: gap.id, revision: 10 });
    send({ ...detail, origin: "coverage", criterion: gap.id, total: 0, rows: [] });
    expect(find("#criterion-note").textContent).toContain("No test is explicitly linked to this criterion");
    expect(find("#empty").textContent).toBe("No tests are mapped here.");
    expect(find("#back").textContent).toBe("Back to coverage");
    action("#back", { type: "back", revision: 10 });

    send({ ...coverage, total: 1, criteria: [decline] });
    expect(document.activeElement).toBe(find("#heading"));
    action("#stories", { type: "stories", revision: 11 });
    send({ ...stories, stories: [pending] });
    action('[aria-label="Open story SHOP-144"]', { type: "story", key: pending.key, criterion: "", revision: 9 });
    send({ ...detail, story: pending, criteria: [], rows: [], total: 0 });
    expect(find("#heading").textContent).toBe("SHOP-144");
    expect(find("#criterion-field").hidden).toBe(true);
    expect(find("#criterion-note").textContent).toBe("No explicit acceptance criteria for this story.");
  } finally {
    close();
  }
});

it("restores the Coverage back destination when a fresh client first receives an open story", async () => {
  const { document, find, send, action, close } = await mount();
  try {
    send({ ...detail, origin: "coverage", criterion: gap.id, total: 0, rows: [] });
    expect(find("#heading").textContent).toBe("SHOP-142 · Card payments");
    expect(find("#back").textContent).toBe("Back to coverage");
    action("#back", { type: "back", revision: 10 });
    send(coverage);
    expect(find("#rows").textContent).toContain("Insufficient funds");
    expect(document.activeElement).toBe(find("#heading"));
  } finally {
    close();
  }
});

it("edits and submits an inline story link using the current source and preview", async () => {
  const { document, posted, find, send, change, action, keydown, close } = await mount();
  try {
    const revision = 12;
    const view = (values: Partial<StoryLinkForm> = {}, busy = false): void => send({
      ...stories, revision, busy, form: { ...form, ...values },
    });
    view();
    const key = find<HTMLInputElement>("#link-key");
    const save = find<HTMLButtonElement>("#link-save");
    expect(find("#link-heading").textContent).toBe("Link to story");
    expect(find("#link-form").hidden).toBe(false);
    expect(find("#story-browser").hidden).toBe(true);
    expect(find("#refresh").hidden).toBe(true);
    expect(find("#link-criterion-fields").hidden).toBe(true);
    expect(document.activeElement).toBe(key);
    expect(key.readOnly).toBe(false);
    expect(key.list?.options[0]?.value).toBe("SHOP-142");
    expect(find("#link-scope option[value='14']").textContent).toContain("Decline expired Visa · features/card.feature:16");
    expect(save.disabled).toBe(true);

    change("#link-key", "shop-14", "input");
    expect(posted.at(-1)).toEqual({ type: "linkField", field: "key", value: "shop-14", revision });
    change("#link-key", "shop-142", "input");
    key.setSelectionRange(4, 4);
    view({ key: "shop-14", preview: 6, tags: ["@REQ_SHOP-14"] });
    expect(key.value).toBe("shop-142");
    expect(document.activeElement).toBe(key);
    expect(key.selectionStart).toBe(4);
    expect(find("#link-preview-section").hidden).toBe(true);
    expect(save.disabled).toBe(true);
    const pending = posted.length;
    save.click();
    expect(posted).toHaveLength(pending);
    view({ key: "shop-142", preview: 7 });
    expect(key.selectionStart).toBe(4);

    change("#link-query", "expired", "input");
    expect(posted.at(-1)).toEqual({ type: "linkField", field: "query", value: "expired", revision });
    view({ key: "shop-142", query: "expired", preview: 8 });
    change("#link-scope", "14", "change");
    expect(posted.at(-1)).toEqual({ type: "linkScope", id: 14, revision });
    const target = "Decline expired Visa · features/card.feature:16";
    const selected = { key: "shop-142", query: "expired", scopeId: 14, target, tags: ["@REQ_SHOP-142"], preview: 9 };
    view(selected);
    expect(find("#link-target").textContent).toBe(target);
    expect(find("#link-preview code").textContent).toBe("@REQ_SHOP-142");

    action("#link-next", { type: "linkPage", page: 2, revision });
    expect(save.disabled).toBe(true);
    view({ ...selected, preview: 10, page: 2, scopes: [{ ...scope, id: 15, label: "Decline Mastercard" }] });
    expect(find("#link-range").textContent).toBe("Page 2 of 2");
    expect(find("#link-target").textContent).toBe(target);
    expect(find<HTMLSelectElement>("#link-scope").value).toBe("");
    expect(save.disabled).toBe(false);
    action("#link-previous", { type: "linkPage", page: 1, revision });
    view({ ...selected, preview: 11 });
    action("#link-save", { type: "linkSave", preview: 11, revision });
    expect(save.disabled).toBe(true);

    view({ ...selected, preview: 11, saving: true }, true);
    expect(find("#link-hint").textContent).toBe("Saving link…");
    expect(find<HTMLButtonElement>("#link-cancel").disabled).toBe(true);
    const before = posted.length;
    keydown("Escape");
    expect(posted).toHaveLength(before);
    view({ ...selected, preview: 11, error: "File changed. Refresh discovery and try again." });
    expect(find("#link-error").textContent).toContain("File changed");
    expect(find<HTMLInputElement>("#link-key").disabled).toBe(false);
    expect(save.disabled).toBe(true);
    action("#link-cancel", { type: "linkCancel", revision });
    send(stories);
    expect(find("#link-form").hidden).toBe(true);
    expect(find("#story-browser").hidden).toBe(false);
    expect(document.activeElement).toBe(find("#heading"));
  } finally {
    close();
  }
});

it("links acceptance criteria in place, allows explicit Jira loads and restores the triggering button", async () => {
  const { document, posted, find, send, change, action, keydown, close } = await mount();
  try {
    send(detail);
    const trigger = find("#linkCriterion");
    trigger.focus();
    action("#linkCriterion", { type: "linkCriterion", revision: 10 });
    const revision = 12;
    const values: StoryLinkForm = {
      ...form, mode: "criterion", fixedStory: true, key: story.key, page: 1, pages: 1, scopeId: scope.id,
      target: "Decline expired Visa · features/card.feature:16", criteria: [decline, gap], local: true, jira: true,
      hint: "Choose a criterion or enter a local ID.",
    };
    const view = (overrides: Partial<StoryLinkForm> = {}, busy = false): void => send({
      ...detail, revision, busy, form: { ...values, ...overrides },
    });
    view();
    expect(find("#link-heading").textContent).toBe("Link to acceptance criterion");
    expect(document.activeElement).toBe(find("#link-query"));
    expect(find<HTMLInputElement>("#link-key").readOnly).toBe(true);
    expect(find<HTMLInputElement>("#link-key").value).toBe(story.key);
    expect(find("#link-pager").hidden).toBe(true);
    expect(find("#link-hint").textContent).toContain("local ID");
    expect(find("#link-local-field").hidden).toBe(false);
    expect(find("#link-criteria").textContent).toContain("SHOP-143 · Declined card");
    const check = '#link-criteria input[value="SHOP-143"]';
    action(check, { type: "linkCheck", id: "SHOP-143", checked: true, revision });
    view({ selected: [decline.id], tags: ["@AC_SHOP-142_SHOP-143"], preview: 6 });
    expect(find<HTMLInputElement>(check).checked).toBe(true);
    action("#link-load", { type: "linkLoad", revision });
    expect(find<HTMLButtonElement>("#link-save").disabled).toBe(true);
    view({ preview: 6 }, true);
    expect(find<HTMLButtonElement>("#link-cancel").disabled).toBe(false);
    view({ preview: 6, error: "Jira capacity reached." });
    expect(find("#link-error").textContent).toBe("Jira capacity reached.");
    expect(find<HTMLInputElement>("#link-local-id").disabled).toBe(false);

    change("#link-local-id", "AC-ADDRESS", "input");
    expect(posted.at(-1)).toEqual({ type: "linkField", field: "localId", value: "AC-ADDRESS", revision });
    view({ localId: "AC-ADDRESS", tags: ["@AC_SHOP-142_AC-ADDRESS"], preview: 7, jira: false });
    expect(find("#link-load").hidden).toBe(true);
    expect(find("#link-error").hidden).toBe(true);
    expect(find("#link-preview code").textContent).toBe("@AC_SHOP-142_AC-ADDRESS");
    keydown("Escape");
    expect(posted.at(-1)).toEqual({ type: "linkCancel", revision });
    send({ ...detail, revision: 13 });
    expect(document.activeElement).toBe(trigger);
  } finally {
    close();
  }
});
