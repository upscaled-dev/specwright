import { JSDOM } from "jsdom";
import { expect, it } from "vitest";
import * as vscode from "vscode";
import { renderImpactDocument } from "../../commands/impact-document";
import { isImpactAction, type ImpactAction, type ImpactView } from "../../webview/impact-protocol";
import { browserClientCode } from "./helpers/browser-client-bundle.mjs";

const instance = "impactSession";
const visa = { label: "Pay with <Visa>", description: "cards.feature:7", detail: "Matched payment", available: true };

async function mount(names = ["Checkout"]) {
  const root = vscode.Uri.file("/specwright");
  const webview = { asWebviewUri: (resource: vscode.Uri) => resource } as vscode.Webview;
  const folders = names.map((name, index) => ({ name, index, uri: vscode.Uri.joinPath(root, name) }));
  const dom = new JSDOM(renderImpactDocument(webview, root, instance, folders), { runScripts: "outside-only" });
  const { document } = dom.window;
  const messages: ImpactAction[] = [];
  Object.defineProperty(dom.window, "acquireVsCodeApi", {
    value: () => ({ postMessage: (message: ImpactAction) => messages.push(message) }),
  });
  dom.window.eval(await browserClientCode("impact-review"));
  const find = (selector: string) => document.querySelector<HTMLInputElement>(selector)!;
  const input = (selector: string, value: string) => {
    find(selector).value = value;
    find(selector).dispatchEvent(new dom.window.Event("input", { bubbles: true }));
  };
  const send = (data: ImpactView) => dom.window.dispatchEvent(new dom.window.MessageEvent("message", { data }));
  return { find, messages, input, send, close: () => dom.window.close() };
}

it("reviews original row indexes across pages and filters, with unavailable rows disabled", async () => {
  const { find, messages, input, send, close } = await mount();
  try {
    expect(find("script").nonce).toBe(instance);
    expect(find("script").getAttribute("src")).toContain("/dist/impact-review.js");
    expect(find("meta[http-equiv]").getAttribute("content")).toContain(`script-src 'nonce-${instance}'`);
    input("#requirement", "  payment  ");
    find("#analyze").click();
    expect(messages).toEqual([{ type: "analyze", instance, folder: 0, text: "payment" }]);
    expect(find("#requirement").disabled).toBe(true);
    const rows = Array.from({ length: 51 }, (_, i) => ({ ...visa, label: i ? `Card ${i}` : visa.label, available: i !== 1 }));
    send({ type: "results", rows, warnings: ["Ambiguous <step>"], revision: 4 });
    expect(find("#warnings").textContent).toBe("Ambiguous <step>");
    expect(find("#rows").textContent).toContain("Pay with <Visa>");
    expect(find("#rows visa")).toBeNull();
    expect(find("#review").disabled).toBe(true);
    expect(find("#rows label:nth-child(2) input").disabled).toBe(true);
    find("#next").click();
    expect(find("#rows").textContent).toContain("Card 50");
    find("#rows input").click();
    find("#previous").click();
    input("#filter", "VISA");
    find("#rows input").click();
    input("#filter", "nothing");
    expect(find("#counts").textContent).toBe("0 of 51 tests · 2 selected");
    input("#filter", "cards.feature:7");
    expect(find("#rows input").checked).toBe(true);
    find("#review").click();
    find("#review").click();
    expect(messages.slice(1)).toEqual([{ type: "review", instance, revision: 4, indexes: [0, 50] }]);
    expect(messages.every(isImpactAction)).toBe(true);
    send({ type: "idle" });
    expect(find("#rows input").checked).toBe(true);
    find("#clear").click();
    expect(find("#review").disabled).toBe(true);
    expect(find("#rows input").checked).toBe(false);
  } finally {close();}
});

it("requires an explicit folder, discards outdated choices on edits and recovers after a failed scan", async () => {
  const { find, messages, input, send, close } = await mount(["Other", "Cards <demo>"]);
  try {
    input("#requirement", "payment");
    expect(find("#analyze").disabled).toBe(true);
    find('input[value="1"]').click();
    expect(find("fieldset").textContent).toContain("Cards <demo>");
    find("#analyze").click();
    expect(messages[0]).toMatchObject({ folder: 1 });
    send({ type: "results", revision: 1, rows: [visa], warnings: [] });
    find("#rows input").click();
    find('input[value="0"]').click();
    expect(find("#results").hidden).toBe(true);
    expect(find("#review").disabled).toBe(true);
    find("#analyze").click();
    send({ type: "notice", message: "Text analysis is unavailable." });
    expect(find("#notice").textContent).toContain("unavailable");
    expect(find("#analyze").disabled).toBe(false);
    find("#analyze").click();
    send({ type: "results", revision: 3, rows: [visa], warnings: [] });
    find("#rows input").click();
    input("#requirement", "refund");
    expect(find("#results").hidden).toBe(true);
    expect(find("#review").disabled).toBe(true);
  } finally {close();}
});

it("rejects extra fields, invalid indexes and oversized requests at the panel boundary", () => {
  const analyze = { type: "analyze", instance, folder: 0, text: "pay" };
  expect(isImpactAction({ ...analyze, folder: -1 })).toBe(false);
  expect(isImpactAction({ ...analyze, text: "x".repeat(2049) })).toBe(false);
  expect(isImpactAction({ ...analyze, file: "other.feature" })).toBe(false);
  for (const indexes of [[], [1, 1], [1.5], ["1"], [-1], [Number.MAX_SAFE_INTEGER + 1], Array(50_001)]) {
    expect(isImpactAction({ type: "review", instance, revision: 1, indexes })).toBe(false);
  }
});
