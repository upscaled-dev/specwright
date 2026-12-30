import * as vscode from "vscode";
import { renderWorkspaceHeader, workspaceWebviewStyles } from "../ui/workspace-webview";
import { contentSecurityPolicy, createNonce, escapeHtml } from "../utils/webview";
import { TITLE_PATTERN_LIMIT } from "../webview/story-protocol";

export function renderStoryDocument(webview: vscode.Webview, extensionUri: vscode.Uri): string {
  const nonce = createNonce();
  const script = webview.asWebviewUri(vscode.Uri.joinPath(extensionUri, "dist", "story-explorer.js"));
  return `<!doctype html>
<html lang="en"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="${escapeHtml(contentSecurityPolicy(nonce))}">
<title>Story Explorer</title>
<style>${workspaceWebviewStyles}
[hidden]{display:none!important}
.workspace-wrap{max-width:1180px;margin:auto;padding-inline:clamp(14px,3vw,32px)}
main{padding-block:20px 28px}
h1,p{margin:0}h1{font-size:25px;line-height:1.2;letter-spacing:-.5px;overflow-wrap:anywhere}
.intro,.tool-row,.story-pager{display:flex;justify-content:space-between;align-items:center;gap:10px;flex-wrap:wrap}
.intro{align-items:baseline}.intro .workspace-actions,.tool-row .workspace-actions{align-items:center}
.view-switch{display:flex;gap:2px;margin-top:14px;border-bottom:1px solid var(--line)}
.view-switch button{background:transparent;border:0;border-radius:0;padding:8px 12px;border-bottom:2px solid transparent}
.view-switch button[aria-current=page]{border-bottom-color:var(--focus);font-weight:700}
#back{margin-bottom:8px}
.reading-note{margin-top:6px;color:var(--muted);font-size:13px}
#notice,#jira-notice{margin-top:8px}
#title-pattern-editor{margin-top:8px;padding:10px 14px}#title-pattern-editor label{display:flex;align-items:center;gap:8px}#title-pattern{width:min(360px,55vw)}
#pattern-preview{margin:8px 0 0;padding-left:24px;max-height:240px;overflow:auto}#pattern-preview li{margin:6px 0}#pattern-preview code{display:block;white-space:pre-wrap;overflow-wrap:anywhere}
.tool-row label{display:flex;align-items:center;gap:7px}
.tool-row label:first-child{flex:1 1 15rem}
#query{flex:1;width:100%;min-width:0;max-width:26rem}
#criterion{max-width:min(64vw,25rem);min-width:0}
#criterion-note{margin-top:8px}
.story-results{padding:0}.story-results .tool-row,.story-results .story-pager,.story-results #criterion-note{padding-inline:14px}
.story-results .tool-row,.story-results .story-pager{padding-block:10px}
.table-scroll{overflow:auto;max-height:min(62vh,40rem);border-block:1px solid var(--line)}
.table-scroll:focus-visible{outline:2px solid var(--focus);outline-offset:-2px}
.workspace-table{white-space:normal;margin-top:0}
.workspace-table :is(th,td){padding:8px 10px;vertical-align:middle;overflow-wrap:anywhere}
.workspace-table th{position:sticky;top:0;z-index:2;background:var(--panel)}
.workspace-table :is(th,td):first-child{position:sticky;left:0;z-index:1;background:var(--panel);padding-left:14px}
.workspace-table th:first-child{z-index:3}
.workspace-table :is(th,td):last-child{padding-right:14px}
.workspace-table tbody tr:last-child td{border:0}
.workspace-table th:first-child{white-space:nowrap}
.workspace-table td strong{display:block;font-weight:600}
.workspace-table td small{display:block;margin-top:3px;color:var(--muted)}
.workspace-table input[type=checkbox]{margin:2px;accent-color:var(--vscode-button-background,var(--teal))}
.link-button{padding:2px 3px;color:var(--vscode-textLink-foreground,var(--blue));background:transparent;border:0;text-align:left}
.link-button:enabled:hover{text-decoration:underline}
.story-key{font-weight:650;white-space:nowrap}
.source-button{display:inline-block;margin-top:2px;font-family:var(--vscode-editor-font-family,monospace);font-size:12px;overflow-wrap:anywhere}
.evidence-passed{color:var(--positive-text)}.evidence-failed{color:var(--failure-text)}.evidence-gap{color:var(--warning-text)}
.evidence{display:block;font-weight:600}
#criterion-review{margin:8px 14px;padding:12px;border:1px solid var(--line);border-radius:6px}
#criterion-review pre{margin:4px 0 12px;white-space:pre-wrap;overflow-wrap:anywhere}
.story-pager span{flex:1;color:var(--muted);font-size:12px}
#empty{padding:20px 14px;border-top:1px solid var(--line)}
.story-link-form{display:grid;gap:14px;max-width:46rem;margin-top:0}
.story-link-form label{overflow-wrap:anywhere}
.story-link-form .link-field{display:grid;gap:4px;min-width:0}
.story-link-form input:not([type=checkbox]),.story-link-form select{width:100%;min-width:0}
.story-link-form fieldset{display:grid;gap:8px;min-width:0;margin:0;padding:10px;border:1px solid var(--line);border-radius:4px}
.story-link-form legend{padding-inline:4px;font-weight:600}
.story-link-form #link-criteria{display:grid;gap:5px}
.story-link-form #link-criteria label{display:flex;align-items:flex-start;gap:7px}
.story-link-form #link-criteria input{flex:none}
.story-link-form #link-load{justify-self:start}
.story-link-form .workspace-actions{justify-content:flex-end}
.story-link-form #link-target{overflow-wrap:anywhere}
.story-link-form #link-error{color:var(--failure-text)}
.story-link-form ul{display:flex;flex-wrap:wrap;gap:4px 12px;margin:4px 0 0;padding:0;list-style:none;overflow-wrap:anywhere}
</style></head><body>
${renderWorkspaceHeader("Specwright", "Workspace / Story Explorer", '<button type="button" id="xray" class="workspace-action workspace-action--quiet" hidden>Open Xray board</button><button type="button" id="refresh" class="workspace-action" disabled>Refresh</button>')}
<main class="workspace-wrap">
  <div id="story-browser">
    <button type="button" id="back" class="workspace-action workspace-action--quiet" hidden>Back to stories</button>
    <div class="intro">
      <div><h1 id="heading" tabindex="-1">Story Explorer</h1><p id="summary" class="reading-note"></p></div>
      <div class="workspace-actions">
        <button type="button" id="saved-impact" class="workspace-action" hidden>Saved impact runs</button>
        <button type="button" id="linkStory" class="workspace-action" hidden>Link to story</button>
        <button type="button" id="linkCriterion" class="workspace-action" hidden>Link to acceptance criterion</button>
        <button type="button" id="jira" class="workspace-action" hidden>Load Jira details</button>
      </div>
    </div>
    <p id="notice" class="workspace-status" role="status">Loading workspace stories…</p>
    <p id="jira-notice" class="workspace-status" role="status" hidden></p>
    <section id="title-pattern-editor" class="workspace-panel" aria-label="Jira title pattern" hidden>
      <div class="tool-row">
        <label>Title pattern <input id="title-pattern" type="text" maxlength="${TITLE_PATTERN_LIMIT}" spellcheck="false" placeholder="(?&lt;title&gt;.+)"></label>
        <button type="button" id="suggest-pattern" class="workspace-action">Scan &amp; suggest</button>
        <button type="button" id="preview-pattern" class="workspace-action">Preview pattern</button>
        <button type="button" id="apply-pattern" class="workspace-action">Apply pattern</button>
        <button type="button" id="reset-pattern" class="workspace-action">Reset pattern</button>
      </div>
      <small id="pattern-scope"></small>
      <p id="pattern-notice" class="workspace-status" role="status"></p>
      <ol id="pattern-preview" aria-label="Criterion pattern matches" hidden></ol>
    </section>
    <nav id="view-switch" class="view-switch" aria-label="Story Explorer views" hidden>
      <button type="button" id="stories">Story Explorer</button>
      <button type="button" id="coverage">Coverage</button>
    </nav>
    <section id="results" class="workspace-panel story-results" aria-labelledby="heading" hidden>
      <div class="tool-row">
        <label><span>Search</span><input type="search" id="query" maxlength="200" placeholder="Story key or test name, e.g. SHOP-142"></label>
        <label id="criterion-field" hidden>Criterion <select id="criterion"></select></label>
        <div id="selection" class="workspace-actions" hidden>
          <span id="selected" class="workspace-status" role="status"></span>
          <button type="button" id="clear" class="workspace-action workspace-action--quiet">Clear selection</button>
          <button type="button" id="run" class="workspace-action workspace-action--primary">Run selected</button>
        </div>
      </div>
      <p id="criterion-note" class="workspace-status" role="status" hidden></p>
      <form id="criterion-review" aria-labelledby="review-heading" hidden>
        <p id="review-heading" tabindex="-1"></p>
        <div id="review-text"></div>
        <div class="workspace-actions">
          <button type="submit" id="review-save" class="workspace-action workspace-action--primary">Confirm review</button>
          <button type="button" id="review-cancel" class="workspace-action">Cancel</button>
        </div>
      </form>
      <div id="table-scroll" class="table-scroll" role="region" aria-label="Story results" tabindex="0">
        <table class="workspace-table"><thead><tr id="columns"></tr></thead><tbody id="rows"></tbody></table>
      </div>
      <p id="empty" class="workspace-status" hidden></p>
      <nav class="story-pager" aria-label="Result pages">
        <span id="range" role="status"></span>
        <button type="button" id="previous" class="workspace-action">Previous</button>
        <button type="button" id="next" class="workspace-action">Next</button>
      </nav>
    </section>
  </div>
  <form id="link-form" class="workspace-panel story-link-form" aria-labelledby="link-heading" hidden>
    <h1 id="link-heading" tabindex="-1">Link to story</h1>
    <p class="workspace-status">Save link adds the tags shown below to your local feature file. Jira and Xray stay unchanged.</p>
    <label class="link-field">Story key
      <input type="text" id="link-key" maxlength="100" spellcheck="false" autocomplete="off">
    </label>
    <datalist id="link-stories"></datalist>
    <fieldset>
      <legend>Scenario or Examples block</legend>
      <label class="link-field">Search scenarios and Examples blocks
        <input type="search" id="link-query" maxlength="200">
      </label>
      <label class="link-field">Scenario or Examples block <select id="link-scope"></select></label>
      <p id="link-target" class="workspace-status" role="status" aria-label="Selected target" hidden></p>
      <nav class="story-pager" id="link-pager" aria-label="Scenario pages">
        <span id="link-range" role="status"></span>
        <button type="button" id="link-previous" class="workspace-action">Previous</button>
        <button type="button" id="link-next" class="workspace-action">Next</button>
      </nav>
    </fieldset>
    <fieldset id="link-criterion-fields" hidden>
      <legend>Acceptance criteria</legend>
      <div id="link-criteria"></div>
      <label id="link-local-field" class="link-field" hidden>Local criterion ID
        <input type="text" id="link-local-id" maxlength="51" spellcheck="false" autocomplete="off">
      </label>
      <button type="button" id="link-load" class="workspace-action" hidden>Load Jira details</button>
    </fieldset>
    <p id="link-hint" class="workspace-status" role="status" hidden></p>
    <p id="link-error" role="alert" hidden></p>
    <div id="link-preview-section" aria-live="polite" hidden>
      <strong>Tags to add</strong>
      <ul id="link-preview"></ul>
    </div>
    <div class="workspace-actions">
      <button type="button" id="link-cancel" class="workspace-action">Cancel</button>
      <button type="submit" id="link-save" class="workspace-action workspace-action--primary" disabled>Save link</button>
    </div>
  </form>
</main>
<script nonce="${nonce}" src="${escapeHtml(script.toString())}"></script>
</body></html>`;
}
