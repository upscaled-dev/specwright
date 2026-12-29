import * as vscode from "vscode";
import { renderWorkspaceHeader, workspaceWebviewStyles } from "../ui/workspace-webview";
import { contentSecurityPolicy, escapeHtml } from "../utils/webview";
import { impactRefLimit, impactTextLimit, runtimeEnvironmentLimit } from "../webview/impact-protocol";
import { impactKnowledgeDocument } from "./impact-knowledge-document";

export function renderImpactDocument(webview: vscode.Webview, extensionUri: vscode.Uri, instance: string,
  folders: readonly vscode.WorkspaceFolder[]): string {
  const script = webview.asWebviewUri(vscode.Uri.joinPath(extensionUri, "dist", "impact-review.js"));
  const scope = folders.length === 1 ? `<p class="workspace-status">${escapeHtml(folders[0]?.name ?? "")}</p>` :
    `<fieldset><legend>Workspace folder</legend>${folders.map((folder, i) =>
      `<label class="choice"><input type="radio" name="folder" value="${i}" required>
       <span>${escapeHtml(folder.name)}<small>${escapeHtml(folder.uri.fsPath)}</small></span></label>`).join("")}</fieldset>`;
  return `<!doctype html>
<html lang="en"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="${escapeHtml(contentSecurityPolicy(instance))}">
<title>Impact Analysis (Experimental)</title>
<style>${workspaceWebviewStyles}
[hidden]{display:none!important}
.workspace-wrap{max-width:940px;margin:auto;padding-inline:clamp(14px,4vw,36px)}
main{padding-block:22px 36px;overflow-wrap:anywhere}
h1,h2,p,fieldset{margin:0}
h1{font-size:24px;letter-spacing:-.4px}
h2{font-size:16px}
fieldset{border:0;padding:0;min-width:0;margin-bottom:14px}
legend{padding:0}
legend,label[for]{font-weight:600}
.row{display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:8px}
#badge{font-size:12px;font-weight:500;vertical-align:middle;color:var(--warning-text);border:1px solid currentColor;border-radius:4px;padding:2px 6px;letter-spacing:normal}
textarea{width:100%;resize:vertical;display:block;margin-block:6px 12px}
#mode,#baseline,#change-target{display:block;width:100%;margin-block:6px 12px}
#notice,#warnings{white-space:pre-line;margin-top:10px}
#warnings{color:var(--warning-text)}
#filter{width:100%;margin:14px 0 8px}
.choice{display:flex;gap:10px;align-items:flex-start;padding:8px 4px;cursor:pointer}
.choice:hover{background:var(--vscode-list-hoverBackground)}
input[type=checkbox],input[type=radio]{accent-color:var(--vscode-focusBorder);margin:3px 0}
main small{display:block;color:var(--muted);font-size:12px}
#rows .choice,.result-row{border-top:1px solid var(--line)}
#rows .choice{padding-block:12px}
#rows .result-row .choice{border:0}
.result-actions{display:flex;gap:8px;flex-wrap:wrap;padding:0 4px 8px}
#change-summary{white-space:pre-line;margin-block:6px}
.choice:has(:checked){background:var(--vscode-list-inactiveSelectionBackground)}
.choice:has(:disabled){cursor:default}
#rows{margin:10px 0;max-height:max(15rem,55vh);overflow:auto}
#pages{justify-content:center}
#saved-run-list{display:flex;flex-wrap:wrap;gap:8px;margin-block:8px}
#saved-run-detail ul{padding-inline-start:24px}
#impact-capability-context{position:sticky;top:0;z-index:1;background:var(--vscode-editor-background);border-left:3px solid var(--vscode-focusBorder);padding:8px 12px;margin:10px 0;max-height:25vh;overflow:auto}
#impact-capability-context h3{margin:0}
#impact-capability-path,#impact-capability-reopen{max-height:55vh;overflow:auto}
#impact-capability-path:empty{display:none}
#impact-capability-path button,#impact-knowledge-versions button{margin:4px}
#impact-capability-options{margin-block:10px}
#impact-capability-options .row{justify-content:flex-start;margin-top:8px}
</style></head>
<body data-instance="${escapeHtml(instance)}">
${renderWorkspaceHeader("Specwright", "Automation", "")}
<main class="workspace-wrap">
  <div class="row"><h1>Impact Analysis <span id="badge">Experimental</span></h1>${folders.length === 1 ? scope : ""}
    <button id="saved-runs" type="button" class="workspace-action workspace-action--quiet" aria-controls="saved" aria-expanded="false">Saved impact runs</button>
  </div>
  <p>Review tests for requirement wording or a committed change. Suggestions can miss affected tests. Keep your full regression suite enabled.</p>
  <button id="impact-team-knowledge" type="button" class="workspace-action workspace-action--quiet" aria-expanded="false">Team knowledge</button>
  <button id="impact-observation-history" type="button" class="workspace-action workspace-action--quiet" aria-expanded="false">Runtime observation history</button>
  <button id="impact-capability-open" type="button" class="workspace-action workspace-action--quiet" aria-expanded="false" aria-controls="impact-capability-reader">Open offline map</button>
  <section id="impact-capability-reader" class="workspace-panel" hidden>
    <h2>Offline capability map</h2>
    <label>Workspace-relative JSON file <input id="impact-capability-open-path" maxlength="512" placeholder="settlement.json"></label>
    <button id="impact-capability-read" type="button" class="workspace-action workspace-action--quiet">Open read-only</button>
    <div id="impact-capability-reopen" aria-live="polite"></div>
  </section>
  <p id="impact-observation-status" role="status"></p>
  <section id="impact-observation-library" class="workspace-panel" aria-labelledby="observation-heading" hidden>
    <h2 id="observation-heading">Imported runtime observations</h2>
    <label>Observation file <input id="impact-observation-import-path" maxlength="512" placeholder="settlement-run.json"></label>
    <button id="impact-observation-import" type="button" class="workspace-action workspace-action--quiet">Import observations</button>
    <div id="impact-observation-review"></div>
  </section>
  <section id="saved" class="workspace-panel" aria-labelledby="saved-heading" hidden>
    <h2 id="saved-heading">Saved impact runs</h2>
    <p id="saved-notice" role="status"></p>
    <div id="saved-run-list"></div>
    <div id="saved-run-detail" hidden></div>
  </section>
  <form id="search" class="workspace-panel">
    ${folders.length > 1 ? scope : ""}
    <label for="mode">Review source</label>
    <select id="mode">
      <option value="wording">Requirement wording</option>
      <option value="criterion">Jira criterion</option>
      <option value="branch">Checked-out branch</option>
      <option value="pull-request">Local pull request</option>
    </select>
    <fieldset id="wording">
      <label for="requirement">Requirement wording</label>
      <textarea id="requirement" maxlength="${impactTextLimit}" rows="3" required aria-describedby="limit" placeholder="Example: Review payment by card"></textarea>
      <small id="limit">Up to 100 words and 2,048 characters. Uses saved files.</small>
    </fieldset>
    <fieldset id="committed" hidden disabled>
      <label for="baseline">Baseline commit, branch or tag</label>
      <input id="baseline" maxlength="${impactRefLimit}" required placeholder="Example: main">
      <label id="change-target-label" for="change-target">Jira criterion tag</label>
      <input id="change-target" maxlength="${impactRefLimit}" required>
      <small>Check out the commit to review. Review uses local Git and saved, committed source.</small>
      <div id="impact-wording-field" hidden>
        <label for="impact-wording">Requirement wording for suggestions (optional)</label>
        <textarea id="impact-wording" maxlength="${impactTextLimit}" rows="2" disabled></textarea>
      </div>
    </fieldset>
    <div class="row">
      <button class="workspace-action workspace-action--primary" id="analyze" disabled>Find tests</button>
    </div>
  </form>
  ${impactKnowledgeDocument}
  <p id="notice" role="status"></p>
  <section id="results" class="workspace-panel" aria-labelledby="heading" hidden>
    <div class="row">
      <h2 id="heading" tabindex="-1">Suggested tests</h2>
      <button id="review" type="button" class="workspace-action workspace-action--primary" disabled>Review selection</button>
    </div>
    <section id="impact-capability-context" hidden></section>
    <p id="change-summary" class="workspace-status" hidden></p>
    <fieldset id="impact-runtime" hidden>
      <label><input type="checkbox" id="impact-trace"> Collect runtime observations</label>
      <label id="impact-environment-field" hidden>Environment label
        <input id="impact-environment" type="text" maxlength="${runtimeEnvironmentLimit}" disabled>
      </label>
    </fieldset>
    <fieldset id="impact-benchmark-options" hidden>
      <legend>Full-suite benchmark</legend>
      <label for="impact-benchmark-environment">Benchmark environment label</label>
      <input id="impact-benchmark-environment" type="text" maxlength="${runtimeEnvironmentLimit}">
      <label for="impact-benchmark-history">Offline defect history path (optional)</label>
      <input id="impact-benchmark-history" type="text" maxlength="512" placeholder=".specwright/defects.json">
      <button id="impact-benchmark" class="workspace-action workspace-action--quiet" type="button" disabled>Benchmark full suite</button>
    </fieldset>
    <div id="impact-benchmark-result" aria-live="polite" hidden></div>
    <p id="warnings" role="status"></p>
    <div id="impact-unresolved"></div>
    <input type="search" id="filter" aria-label="Filter tests by name or file" placeholder="Filter tests by name or file">
    <div class="row">
      <p id="counts" class="workspace-status" role="status"></p>
      <button id="clear" type="button" class="workspace-action workspace-action--quiet" disabled>Clear selection</button>
    </div>
    <fieldset id="impact-capability-options" hidden>
      <legend>Capability evidence</legend>
      <small>Dates limit saved observations only. Export includes every filtered example across all pages. Review selection runs only checked tests.</small>
      <div class="row">
        <label>From (UTC) <input id="impact-capability-from" type="date"></label>
        <label>Through (UTC) <input id="impact-capability-to" type="date"></label>
        <button id="impact-capability-preview" type="button">Preview offline map</button>
      </div>
      <div id="impact-capability-preview-detail" role="status"></div>
      <div class="row" id="impact-capability-save" hidden>
        <label>New workspace-relative JSON file <input id="impact-capability-export-path" maxlength="512" placeholder="settlement.json"></label>
        <button id="impact-capability-export" type="button">Save offline map</button>
      </div>
      <p id="impact-capability-status" role="status"></p>
    </fieldset>
    <div id="impact-capability-path" aria-live="polite"></div>
    <div id="rows"></div>
    <nav id="pages" class="row" aria-label="Result pages">
      <button id="previous">Previous</button><span id="page"></span><button id="next">Next</button>
    </nav>
  </section>
</main>
<script nonce="${instance}" src="${escapeHtml(script.toString())}"></script>
</body></html>`;
}
