import { capabilityPreview, type CapabilitySnapshot } from "../../webview/impact-capability-protocol";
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
  expect(messages.shift()).toEqual({ type: "ready", instance });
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

it("starts a committed review from visible controls and opens the rendered test and changed source locations", async () => {
  const { find, messages, input, send, close } = await mount();
  try {
    input("#mode", "pull-request");
    expect(find("#committed").hidden).toBe(false);
    expect(find("#change-target-label").textContent).toBe("Pull request number");
    input("#baseline", "main");
    input("#change-target", "17");
    expect(find("#analyze").textContent).toBe("Review change");
    find("#analyze").click();
    expect(messages).toEqual([{ type: "analyze-change", instance, folder: 0, mode: "pull-request", baseline: "main", target: "17" }]);
    const base = "a".repeat(40);
    const head = "b".repeat(40);
    send({ type: "results", revision: 5, warnings: [], change: { base, head },
      rows: [{ ...visa, testSource: true, changedSource: "pay.ts:4" }] });
    expect(find("#change-summary").textContent).toBe(`Base commit ${base}\nHead commit ${head}`);
    expect(find("#rows button:first-child").textContent).toBe("Open test cards.feature:7");
    find("#rows button:first-child").click();
    send({ type: "idle" });
    expect(find("#rows button:last-child").textContent).toBe("Open changed source pay.ts:4");
    find("#rows button:last-child").click();
    expect(messages.slice(1)).toEqual([
      { type: "open", instance, revision: 5, index: 0, target: "test" },
      { type: "open", instance, revision: 5, index: 0, target: "change" },
    ]);
    expect(messages.every(isImpactAction)).toBe(true);
    expect(find("#rows input").checked).toBe(false);
    send({ type: "notice", message: "The checked-out change has changed. Review again." });
    expect(find("#change-summary").hidden).toBe(true);
    expect(find("#results").hidden).toBe(true);
  } finally {close();}
});

it("rejects extra fields, invalid indexes and oversized requests at the panel boundary", () => {
  const analyze = { type: "analyze", instance, folder: 0, text: "pay" };
  expect(isImpactAction({ ...analyze, folder: -1 })).toBe(false);
  expect(isImpactAction({ ...analyze, text: "x".repeat(2049) })).toBe(false);
  expect(isImpactAction({ ...analyze, file: "other.feature" })).toBe(false);
  const open = { type: "open", instance, revision: 1, index: 0, target: "test" };
  expect(isImpactAction({ ...open, path: "other.feature" })).toBe(false);
  expect(isImpactAction({ ...open, target: "file" })).toBe(false);
  for (const indexes of [[], [1, 1], [1.5], ["1"], [-1], [Number.MAX_SAFE_INTEGER + 1], Array(50_001)]) {
    expect(isImpactAction({ type: "review", instance, revision: 1, indexes })).toBe(false);
  }
});

it("opens one exact saved artifact and renders its approved row, branch, commits and reason", async () => {
  const { find, messages, send, close } = await mount();
  try {
    find("#saved-runs").click();
    expect(messages[0]).toEqual({ type: "saved-runs", instance });
    send({ type: "saved-runs", runs: [] });
    expect(find("#saved-notice").textContent).toBe("No saved impact runs.");
    const older = { id: "visa-run", createdAt: 1000, branch: "SHOP-142-payment", selected: 1 };
    send({ type: "saved-runs", runs: [{ ...older, id: "another-run", createdAt: 2000 }, older] });
    find('button[data-run-id="visa-run"]').click();
    expect(messages[1]).toEqual({ type: "saved-run", instance, id: older.id });
    const base = "a".repeat(40);
    const head = "b".repeat(40);
    const run = { ...older, base, head, repositoryId: "repo", graphFingerprint: "c".repeat(64), state: "complete",
      rows: [{ file: "cards.feature", line: 7, label: "Pay with Visa", reason: "Change path Pay with Visa → pay" }] };
    send({ type: "saved-run", run });
    const detail = find("#saved-run-detail");
    expect(detail.hidden).toBe(false);
    for (const part of ["Run visa-run", "Branch SHOP-142-payment", `Base commit ${base}`, `Head commit ${head}`,
      "Pay with Visa (cards.feature:7)", "Change path Pay with Visa → pay"]) {expect(detail.textContent).toContain(part);}
    expect(detail.textContent).not.toContain("another-run");
    expect(detail.textContent).not.toContain("Amex");
    send({ type: "saved-runs", runs: [{ ...older, id: "newer-run" }, older] });
    expect(find('button[data-run-id="newer-run"]')).toBeTruthy();
    expect(detail.textContent).toContain("Run visa-run");
    send({ type: "saved-runs", runs: [] });
    send({ type: "saved-run", run });
    expect(detail.hidden).toBe(true);
    expect(detail.textContent).toBe("");
    expect(find("#saved-notice").textContent).toBe("This impact run is unavailable in the current list.");
    const other = { ...older, id: "other-story-run" };
    send({ type: "saved-runs", story: "SHOP-143", runs: [other] });
    send({ type: "saved-run", run });
    expect(detail.hidden).toBe(true);
    send({ type: "saved-run", run: { ...run, ...other } });
    expect(detail.hidden).toBe(false);
    expect(detail.textContent).toContain("Run other-story-run");
  } finally {close();}
});

it("lists mixed saved evidence by category and preserves distinct failed and unrun rows in story scope", async () => {
  const { find, messages, input, send, close } = await mount();
  try {
    input("#mode", "criterion");
    input("#baseline", "main");
    input("#change-target", "@AC_SHOP-142_1");
    input("#impact-wording", "Wallet chargeback");
    find("#analyze").click();
    expect(messages[0]).toMatchObject({ type: "analyze-change", mode: "criterion", wording: "Wallet chargeback" });
    const base = "a".repeat(40);
    const head = "b".repeat(40);
    const unresolved = ["Some changed source in src/unknown.ts could not be mapped to the after graph."];
    const evidence = [
      { file: "cards.feature", line: 7, label: "Pay with Visa", reason: "Mapped to SHOP-142 AC-1", kind: "direct", selected: true, outcome: "failed" },
      { file: "cards.feature", line: 8, label: "Pay with Amex", reason: "Mapped to SHOP-142 AC-1", kind: "direct", selected: false, outcome: "no result" },
      { file: "cards.feature", line: 11, label: "Pay with Debit", reason: "Change path Pay with Debit → pay", kind: "inferred", selected: false, outcome: "no result" },
      { file: "wallet.feature", line: 3, label: "Wallet chargeback", reason: "Matched chargeback in the test title", kind: "wording", selected: false, outcome: "no result" },
    ] as const;
    send({ type: "results", revision: 6, warnings: [], change: { base, head, criterion: "SHOP-142 AC-1", unresolved },
      rows: evidence.map(row => ({ label: row.label, kind: row.kind, detail: row.reason, description: `${row.file}:${row.line}`, available: true })) });
    expect(find('#rows [data-evidence="wording"]').textContent).toContain("Wallet chargeback");
    expect(find('#rows [data-evidence="direct"]').textContent).not.toContain("Wallet chargeback");
    expect(find('#impact-unresolved [data-evidence="unresolved"]').textContent).toContain("src/unknown.ts");
    expect(find('#rows [data-evidence="wording"] input').checked).toBe(false);

    const run = { id: "payment-review", createdAt: 1000, branch: "payments", selected: 1 };
    send({ type: "saved-runs", story: "SHOP-142 AC-1", runs: [run] });
    expect(find("#saved").hidden).toBe(false);
    expect(find("#analyze").disabled).toBe(false);
    find('button[data-run-id="payment-review"]').click();
    expect(messages[1]).toEqual({ type: "saved-run", instance, id: run.id });
    send({ type: "saved-run", run: { ...run, state: "complete", base, head, criterion: "SHOP-142 AC-1", repositoryId: "repo",
      graphFingerprint: "c".repeat(64), rows: evidence, analysis: { unresolved, omittedRows: 1, omittedWarnings: 1 } } });
    expect(find('#saved-run-detail [data-evidence="direct"]').textContent).toMatch(/Visa \(cards\.feature:7\).*Selected · Failed.*Amex \(cards\.feature:8\).*Unselected · No result/);
    expect(find('#saved-run-detail [data-evidence="inferred"]').textContent).toContain("Pay with Debit (cards.feature:11)");
    expect(find('#saved-run-detail [data-evidence="wording"]').textContent).toContain("Wallet chargeback (wallet.feature:3)");
    expect(find('#saved-run-detail [data-evidence="unresolved"]').textContent).toContain("src/unknown.ts");
    expect(find("#saved-run-detail").textContent).toContain("Saved evidence limit reached. 1 test and 1 warning omitted.");
  } finally {close();}
});

it("opts in once from a committed review and keeps unknown runtime evidence visible in saved runs", async () => {
  const { find, messages, input, send, close } = await mount();
  try {
    expect(find("#impact-runtime").hidden).toBe(true);
    input("#mode", "branch");
    input("#baseline", "main");
    input("#change-target", "payment");
    find("#analyze").click();
    const base = "a".repeat(40);
    const head = "b".repeat(40);
    send({ type: "results", revision: 6, warnings: [], change: { base, head }, rows: [visa] });
    expect(find("#impact-runtime").hidden).toBe(false);
    expect(find("#impact-trace").checked).toBe(false);
    find("#rows input").click();
    find("#impact-trace").click();
    expect(find("#review").disabled).toBe(true);
    input("#impact-environment", "local checkout");
    find("#review").click();
    expect(messages[1]).toEqual({ type: "review", instance, revision: 6, indexes: [0], traceEnvironment: "local checkout" });
    expect(isImpactAction(messages[1])).toBe(true);
    expect(isImpactAction({ ...messages[1], traceEnvironment: "\n" })).toBe(false);
    send({ type: "idle" });
    expect(find("#impact-trace").checked).toBe(false);
    find("#review").click();
    expect(messages[2]).toEqual({ type: "review", instance, revision: 6, indexes: [0] });
    send({ type: "idle" });

    find("#saved-runs").click();
    const run = { id: "visa-run", createdAt: 1, branch: "payment", selected: 2 };
    send({ type: "saved-runs", runs: [run] });
    find('button[data-run-id="visa-run"]').click();
    const rows = [7, 8].map(line => ({ file: "cards.feature", line, label: line === 7 ? "Visa" : "Amex", selected: true, reason: "Mapped" }));
    send({ type: "saved-run", run: { ...run, base, head, rows, repositoryId: "repo", graphFingerprint: "c".repeat(64), state: "partial",
      runtime: { environment: "local checkout", incomplete: true, attempts: [{
        file: "cards.feature", line: 7, project: "checkout", projectId: "checkout", invocation: 1, repetition: 1,
        attempt: 1, status: "failed", truncated: true, locations: [
          { kind: "step", file: "pay.ts", line: 11 },
          { kind: "assertion", file: "pay.ts", line: 12, outcome: "failed" },
        ],
      }, {
        file: "cards.feature", line: 7, project: "", projectId: "", invocation: 1, repetition: 2,
        attempt: 1, status: "interrupted", truncated: false, locations: [],
      }] } } });
    const visaAttempt = '[data-runtime-row="cards.feature:7"] [data-attempt="1"][data-project="checkout"]';
    expect(find(`${visaAttempt} [data-evidence="reached"]`).textContent).toBe("Reached step locationspay.ts:11");
    expect(find(`${visaAttempt} [data-evidence="assertions"]`).textContent).toBe("Assertion evidencepay.ts:12 · failed");
    expect(find(visaAttempt).textContent).toContain("Some locations are unknown for this attempt.");
    expect(find('[data-runtime-row="cards.feature:8"]').textContent).toContain("Runtime observations are unknown for this test.");
    expect(find('[data-project=""]').textContent).toContain("Default project · Attempt 1 · Interrupted · Repetition 2");
    expect(find('[data-project=""] [data-evidence="assertions"]').textContent).toBe("Assertion evidenceUnknown");
    expect(find('[data-evidence="runtime"]').textContent).toContain("Some runtime observations are unavailable.");
    const exportButton = find("#impact-observation-export");
    expect(exportButton.disabled).toBe(true);
    input("#impact-observation-origin", "Checkout team");
    input("#impact-observation-export-path", "review.json");
    exportButton.click();
    const action = messages.at(-1);
    expect(action).toEqual({ type: "observation-export", instance, id: run.id, path: "review.json", origin: "Checkout team" });
    expect(isImpactAction(action)).toBe(true);
    expect(isImpactAction({ ...action, origin: "../untrusted" })).toBe(false);
    send({ type: "observation-exported", message: "Saved review.json" });
    expect(find("#impact-observation-status").textContent).toBe("Saved review.json");
  } finally {close();}
});

it("sends only the current committed benchmark inputs and ignores replies from another review", async () => {
  const { find, messages, input, send, close } = await mount();
  try {
    const change = { base: "a".repeat(40), head: "b".repeat(40) };
    send({ type: "results", revision: 6, warnings: [], change, rows: [visa] });
    const button = find("#impact-benchmark");
    expect(button.disabled).toBe(true);
    input("#impact-benchmark-environment", " local checkout ");
    input("#impact-benchmark-history", " defects.json ");
    button.click();
    const action = messages[0]!;
    expect(action).toEqual({ type: "benchmark", instance, revision: 6, history: "defects.json", environment: "local checkout" });
    expect(isImpactAction(action)).toBe(true);
    for (const malformed of [{ extra: true }, { history: "" }, { revision: -1 }, { environment: "\n" }]) {
      expect(isImpactAction({ ...action, ...malformed })).toBe(false);
    }
    const result = { state: "unavailable" as const, message: "Canceled at checkout" };
    send({ type: "benchmark", revision: 5, result });
    expect(find("#impact-benchmark-result").hidden).toBe(true);
    send({ type: "benchmark", revision: 6, result });
    expect(find("#impact-benchmark-result").textContent).toContain(result.message);
  } finally {
    close();
  }
});

it("keeps vocabulary decisions explicit, clears stale proposals and binds knowledge to its project and domain", async () => {
  const { find, messages, input, send, close } = await mount();
  const scope = { project: "SHOP", domain: "payments" };
  const view = { scope, version: 2, versions: [1, 2], glossary: [{ term: "refund", alternative: "void", relation: "related" as const }],
    rules: [{ capability: "Refunds", criterion: "@AC_SHOP-1_1", wording: "Refund a captured payment" }] };
  const field = (id: string) => find("#impact-knowledge-" + id);
  const fill = (id: string, value: string) => input("#impact-knowledge-" + id, value);
  const reply = (state: Extract<ImpactView, { type: "knowledge" }>["view"]) => {
    send({ type: "knowledge", folder: 0, view: state });
    send({ type: "idle" });
  };
  const check = (type: string) => {
    const action = messages.shift()!;
    expect(action).toMatchObject({ type, instance, scope, folder: 0 });
    expect(isImpactAction(action)).toBe(true);
    expect(isImpactAction({ ...action, extra: "draft" })).toBe(false);
  };
  try {
    find("#impact-team-knowledge").click();
    expect(field("use").disabled).toBe(true);
    fill("project", scope.project);
    fill("domain", scope.domain);
    field("load").click();
    check("knowledge-load");
    reply(view);
    expect(field("versions").textContent).toContain("refund · void · related");
    expect(field("versions").textContent).toContain(view.rules[0]!.wording);
    find('[data-knowledge-rollback="1"]').click();
    check("knowledge-rollback");
    reply(view);
    const terms = { term: "refund", alternative: "void" };
    fill("term", terms.term);
    fill("alternative", terms.alternative);
    field("review").click();
    check("knowledge-review");
    const evidence = { origin: "requirement" as const, reference: "SHOP-1", text: "Request a refund or void" };
    const proposal = { ...terms, supporting: [evidence], conflicting: [], eligible: false };
    reply({ ...view, proposal });
    expect(field("approve").disabled).toBe(true);
    fill("correction", "Do not void a settled transaction");
    field("add-correction").click();
    check("knowledge-correction");
    expect(field("correction").value).toBe("");
    reply({ ...view, proposal: { ...proposal, conflicting: [{ ...evidence, origin: "reviewer-correction" }], eligible: true } });
    fill("relationship", "distinct");
    field("approve").click();
    check("knowledge-approve");
    reply({ ...view, proposal });
    fill("term", "return");
    expect(field("decision").hidden).toBe(true);
    fill("capability", "Refunds");
    fill("criterion", "@AC_SHOP-1_1");
    fill("rule", "Return funds after settlement");
    field("approve-rule").click();
    check("knowledge-rule");
    reply(view);
    field("use").click();
    input("#requirement", "refund");
    find("#analyze").click();
    expect(messages.shift()).toMatchObject({ type: "analyze", knowledge: scope });
    send({ type: "results", revision: 3, warnings: [], rows: [visa] });
    fill("domain", "delivery");
    reply(view);
    expect(field("versions").textContent).toBe("");
    expect(find("#results").hidden).toBe(true);
  } finally {
    close();
  }
});

it("receives reviewed knowledge while the folder is busy and drops private drafts when switching roots", async () => {
  const { find, input, messages, send, close } = await mount(["Private project", "Checkout"]);
  try {
    const scope = { project: "SHOP", domain: "payments" };
    const view = { scope, version: 1, versions: [1], rules: [], glossary: [] };
    find('input[name="folder"][value="1"]').click();
    find("#impact-team-knowledge").click();
    input("#impact-knowledge-project", scope.project);
    input("#impact-knowledge-domain", scope.domain);
    const load = find("#impact-knowledge-load");
    load.click();
    expect(messages.shift()).toMatchObject({ type: "knowledge-load", folder: 1 });
    expect(find('input[name="folder"][value="1"]').disabled).toBe(true);
    send({ type: "knowledge", folder: 1, view });
    send({ type: "idle" });
    expect(find("#impact-knowledge-versions").textContent).toContain("Version 1");
    expect(load.disabled).toBe(false);
    find("#impact-knowledge-use").click();
    const privateInputs = ["term", "alternative", "history", "correction", "capability", "criterion", "rule"];
    for (const id of privateInputs) {input("#impact-knowledge-" + id, "confidential");}
    find('input[name="folder"][value="0"]').click();
    send({ type: "knowledge", folder: 1, view });
    expect(find("#impact-knowledge-use").checked).toBe(false);
    expect(find("#impact-knowledge-versions").textContent).toBe("");
    for (const id of privateInputs) {expect(find("#impact-knowledge-" + id).value, id).toBe("");}
  } finally {
    close();
  }
});

it("pages through imported attempts across branches and never carries a private history over to another folder", async () => {
  const { find, messages, send, input, close } = await mount(["Other", "Checkout"]);
  try {
    const history = find("#impact-observation-history");
    expect(history.disabled).toBe(true);
    find('input[name="folder"][value="1"]').click();
    history.click();
    const request = messages.shift();
    expect(request).toEqual({ type: "observation-history", instance, folder: 1 });
    expect(isImpactAction(request)).toBe(true);
    expect(isImpactAction({ ...request, folder: -1 })).toBe(false);
    const observation = (line: number) => ({
      branch: "payments", origin: "checkout", originId: "team", runId: "report-1", environment: "local",
      revision: "a".repeat(40), graphFingerprint: "f".repeat(64), incomplete: false,
      attempt: { file: "cards.feature", line, project: "", projectId: "", attempt: 1, repetition: 1, invocation: 1,
        status: "passed" as const, truncated: false, locations: [] },
    });
    const rows = Array.from({ length: 40 }, (_, index) => ({ state: "accepted" as const, variants: [observation(index + 1)] }));
    const entry = { ...observation(45), branch: "returns", incomplete: true };
    const dispute = { ...entry, attempt: { ...entry.attempt, project: "Browser", environment: "preview", locations: [
      { kind: "bdd-step" as const, file: "cards.feature", line: 3 }, { kind: "step" as const, file: "pay.ts", line: 4 },
      { kind: "assertion" as const, file: "pay.ts", line: 5, outcome: "failed" as const },
    ] } };
    const library = { accepted: 40, conflicts: 1, variants: 2, branches: [
      { branch: "payments", observations: rows }, { branch: "returns", observations: [{ state: "conflict" as const, variants: [entry, dispute] }] },
    ] };
    const view = find("#impact-observation-review");
    send({ type: "observation-library", folder: 1, library });
    send({ type: "idle" });
    expect(view.textContent).toContain("cards.feature:40");
    expect(view.textContent).not.toContain("cards.feature:45");
    find("#impact-observation-review button:last-child").click();
    const conflict = find('[data-observation-state="conflict"]');
    expect(conflict.textContent).toContain("pay.ts:5 · Assertion · failed");
    expect(conflict.textContent).toContain("cards.feature:3 · BDD step");
    expect(conflict.textContent).toContain("pay.ts:4 · Test step");
    find("#impact-observation-review button").click();
    expect(view.textContent).toContain("cards.feature:1");
    input("#impact-observation-import-path", "runs/old.json");
    find("#impact-observation-import").click();
    const action = messages.shift();
    expect(action).toEqual({ type: "observation-import", instance, folder: 1, path: "runs/old.json" });
    expect(isImpactAction(action)).toBe(true);
    expect(isImpactAction({ ...action, path: "" })).toBe(false);
    send({ type: "observation-library", folder: 1, message: "File missing" });
    send({ type: "idle" });
    expect(view.textContent).toContain("cards.feature:1");
    send({ type: "observation-library", folder: 1, message: "History unavailable", clear: true });
    expect(view.textContent).toBe("");
    expect(find("#impact-observation-status").textContent).toBe("History unavailable");
    send({ type: "observation-library", folder: 1, library });
    expect(view.textContent).toContain("cards.feature:1");
    find('input[name="folder"][value="0"]').click();
    send({ type: "observation-library", folder: 1, library });
    expect(view.textContent).toBe("");
    expect(find("#impact-observation-import-path").value).toBe("");
  } finally {
    close();
  }
});

it("keeps the reviewed rule pinned, scopes previews to the current filter and reopens a read-only graph", async () => {
  const { find, input, send, messages, close } = await mount(["Checkout", "Billing"]);
  const scope = { project: "SHOP", domain: "payments" };
  const rule = { criterion: "@AC_SHOP-142_1", capability: "Checkout", wording: "Charge <Visa> once." };
  const pin = { scope, rule, story: "SHOP-142", knowledgeVersion: 2, branch: "main",
    source: { repositoryId: "r", revision: "reviewed-head", graphFingerprint: "g" } };
  const examples = Array.from({ length: 51 }, (_, i) => ({
    id: `n${i + 1}`, file: "cards.feature", line: i + 7, label: i ? `Card ${i}` : visa.label, selected: i === 0,
  }));
  const nodes = examples.map(row => ({ ...row, type: "Example" as const }));
  const snapshot: CapabilitySnapshot = {
    kind: "impact-capability", schemaVersion: 1, pin, filter: "", dates: {}, examples, nodes,
    edges: [{ from: "n1", to: "n2" }, { from: "n2", to: "n1" }],
    unresolved: [{ node: "n2", reason: "ambiguous-step", count: 2 }, { node: "n3", reason: "missing-step", count: 0 }],
    observations: [], omittedEdges: 0, omittedObservations: 0,
  };
  const field = (id: string) => find(`#impact-capability-${id}`);
  const idle = () => send({ type: "idle" });
  try {
    expect(field("open").disabled).toBe(true);
    find('input[name="folder"][value="1"]').click();
    input("#impact-knowledge-project", "SHOP");
    input("#impact-knowledge-domain", "payments");
    send({ type: "knowledge", folder: 1, view: { scope, version: 2, versions: [1, 2], rules: [rule], glossary: [] } });
    input("#impact-knowledge-search", "other");
    expect(find("[data-knowledge-rule]").hidden).toBe(true);
    input("#impact-knowledge-search", "checkout");
    find("[data-knowledge-explore]").click();
    expect(messages.at(-1)).toMatchObject({ type: "capability-explore", folder: 1, scope, criterion: rule.criterion, version: 2 });
    const revision = 8;
    const rows = examples.map(row => ({ ...visa, label: row.label, file: row.file, testSource: true as const }));
    send({ type: "results", revision, capability: pin, warnings: [], rows });
    expect(field("context").textContent).toContain("SHOP-142");
    expect(field("context").querySelector("visa")).toBeNull();
    find("#rows input").click();
    find("#next").click();
    find("#rows input").click();
    input("#filter", "visa");
    find("[data-capability-inspect]").click();
    expect(messages.at(-1)).toMatchObject({ type: "capability-inspect", revision, index: 0, dates: {} });
    send({ type: "capability-path", revision, index: 0, path: { ...snapshot, omittedEdges: 1, observations: [{
      runId: "saved", recordedAt: 42, environment: "test", incomplete: true,
      attempt: { file: "cards.feature", line: 7, project: "checkout", projectId: "checkout", repetition: 1, invocation: 1,
        attempt: 1, status: "passed", locations: [{ file: "pay.ts", line: 42, kind: "assertion", outcome: "passed" }], truncated: false },
    }] } });
    idle();
    expect(field("path").textContent).toContain("Multiple matching definitions (2)");
    expect(field("path").textContent).toContain("pay.ts:42");
    expect(field("path").textContent).toContain("Project ID checkout");
    expect(field("path").textContent).not.toContain("No matching step");
    find('[data-capability-source="n2"]').click();
    expect(messages.at(-1)).toMatchObject({ type: "capability-source", revision, index: 0, node: "n2" });
    idle();
    input("#impact-capability-from", "2026-03-21");
    input("#impact-capability-to", "2026-03-20");
    expect(field("path").textContent).toBe("");
    expect(field("preview").disabled).toBe(true);
    input("#impact-capability-to", "2026-04-20");
    const dates = { from: "2026-03-21", to: "2026-04-20" };
    field("preview").click();
    expect(messages.at(-1)).toMatchObject({ type: "capability-preview", revision, dates, filter: "visa", indexes: [0] });
    const preview = capabilityPreview({ ...snapshot, dates, filter: "visa", examples: examples.slice(0, 1) });
    send({ type: "capability-preview", revision: 7, preview });
    expect(field("save").hidden).toBe(true);
    send({ type: "capability-preview", revision, preview });
    idle();
    expect(field("preview-detail").textContent).toContain("1 checked");
    input("#impact-capability-export-path", "visa.json");
    field("export").click();
    expect(messages.at(-1)).toMatchObject({ type: "capability-export", path: "visa.json", dates, filter: "visa", indexes: [0] });
    send({ type: "capability-exported", revision, message: "Saved" });
    idle();
    find("#clear").click();
    expect(field("save").hidden).toBe(true);
    field("open").click();
    input("#impact-capability-open-path", "all.json");
    field("read").click();
    expect(messages.at(-1)).toMatchObject({ type: "capability-reopen", folder: 1, path: "all.json" });
    send({ type: "capability-reopened", folder: 0, snapshot });
    expect(find("#results").hidden).toBe(false);
    send({ type: "capability-reopened", folder: 1, snapshot });
    idle();
    expect(find("#results").hidden).toBe(true);
    const offline = field("reopen");
    expect(offline.textContent).toContain("Partial");
    expect(offline.textContent).toContain("any start to any end");
    find('#impact-capability-reopen button:last-child:not([data-capability-example])').click();
    expect(offline.textContent).toContain("Card 50");
    find('#impact-capability-reopen button:not([data-capability-example])').click();
    find('[data-capability-example="n1"]').click();
    expect(offline.textContent).toContain("Multiple matching definitions");
    expect(offline.querySelector("[data-capability-source]")).toBeNull();
    input("#impact-capability-reopen input", "not a card");
    expect(offline.textContent).toContain("No saved examples match");
    expect(messages.every(isImpactAction)).toBe(true);
    find('input[name="folder"][value="0"]').click();
    expect(offline.textContent).toBe("");
  } finally {close();}
});

it("keeps a large capability usable when the export limit is exceeded and separates same-name projects", async () => {
  const { find, input, send, messages, close } = await mount();
  const capability = { story: "SHOP-142", knowledgeVersion: 1, branch: null,
    source: { repositoryId: "r", revision: "head", graphFingerprint: "g" }, scope: { project: "SHOP", domain: "payments" },
    rule: { capability: "Checkout", criterion: "@AC_SHOP-142_1", wording: "Charge once." } };
  const rows = Array.from({ length: 10_001 }, (_, index) => ({
    ...visa, label: index ? `Card ${index}` : "Unique card", file: "cards.feature", testSource: true as const,
  }));
  const preview = "#impact-capability-preview";
  try {
    send({ type: "results", revision: 9, capability, rows, warnings: [] });
    expect(find("#impact-capability-context").textContent).toContain("Detached HEAD");
    expect(find(preview).disabled).toBe(true);
    expect(find("#impact-capability-status").textContent).toContain("Narrow the filter");
    find(preview).click();
    expect(messages).toHaveLength(0);
    find("#rows input").click();
    input("#filter", "Unique card");
    expect(find(preview).disabled).toBe(false);
    find(preview).click();
    expect(messages.at(-1)).toMatchObject({ type: "capability-preview", indexes: [0], filter: "Unique card" });
    send({ type: "capability-preview", revision: 9, message: "Preview unavailable" });
    send({ type: "idle" });
    expect(find("#impact-capability-save").hidden).toBe(true);
    find("[data-capability-inspect]").click();
    const location = { file: "cards.feature", line: 7 };
    const node = { id: "n1", type: "Example" as const, label: "Unique card", ...location };
    send({ type: "capability-path", revision: 9, index: 0, path: {
      nodes: [node], edges: [], unresolved: [{ node: "n1", reason: "omitted-path", count: 0 }], omittedEdges: 0, omittedObservations: 1,
      observations: ["desktop", "mobile", ""].map(projectId => ({
        runId: "same-run", recordedAt: 5000, environment: "ci", incomplete: false,
        attempt: { ...location, project: "checkout", projectId, attempt: 1, repetition: 1, invocation: 1, truncated: false,
          locations: [], status: projectId === "mobile" ? "failed" as const : "passed" as const },
      })),
    } });
    send({ type: "idle" });
    const path = find("#impact-capability-path");
    expect(path.textContent).toContain("Path omitted");
    expect(path.textContent).toMatch(/Project ID desktop.*Passed.*Project ID mobile.*Failed.*Project ID default/u);
    input("#impact-capability-from", "2026-05-12");
    input("#impact-capability-to", "2026-05-01");
    find("[data-capability-inspect]").click();
    expect(messages).toHaveLength(2);
    input("#impact-capability-to", "");
    find("[data-capability-inspect]").click();
    send({ type: "capability-path", revision: 9, index: 0, path: undefined, message: "Evidence unavailable" });
    expect(path.textContent).toBe("Evidence unavailable");
    send({ type: "capability-path", revision: 9, index: 0, path: {
      nodes: [node], edges: [], unresolved: [], observations: [], omittedEdges: 0, omittedObservations: 1,
    } });
    expect(path.textContent).toContain("Saved observations may be incomplete");
  } finally {close();}
});
