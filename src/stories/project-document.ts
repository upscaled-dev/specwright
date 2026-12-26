import * as vscode from "vscode";
import { renderWorkspaceHeader, workspaceWebviewStyles } from "../ui/workspace-webview";
import { contentSecurityPolicy, escapeHtml } from "../utils/webview";
import { projectQueryLimit } from "../webview/project-search-protocol";

export function renderProjectDocument(webview: vscode.Webview, extensionUri: vscode.Uri, instance: string): string {
  const script = webview.asWebviewUri(vscode.Uri.joinPath(extensionUri, "dist", "project-search.js"));
  return `<!doctype html>
<html lang="en"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="${escapeHtml(contentSecurityPolicy(instance))}">
<title>Jira Project Search</title>
<style>${workspaceWebviewStyles}
[hidden]{display:none!important}
.workspace-wrap{max-width:1000px;margin:auto;padding-inline:clamp(14px,3vw,32px)}
main{padding-block:20px 28px}
h1,h2,h3,p,dl{margin:0}
h1{font-size:25px}h2{font-size:16px}h3{font-size:14px}
dd{margin:0;overflow-wrap:anywhere}
dt{color:var(--muted);font-size:12px}
dl{display:flex;gap:12px 22px;flex-wrap:wrap;margin-block:10px}
#scope-fields{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,10rem),1fr));gap:8px 12px;border:0;padding:0;margin:0;min-width:0}
#scope-fields label{display:grid;gap:4px;min-width:0}
#scope-fields input{min-width:0;width:100%}
#timezone-note{margin-block:6px 12px}
#notice{margin-top:8px}
#snapshot{margin-top:5px;overflow-wrap:anywhere}
#search-form{display:flex;gap:6px;align-items:end;margin-top:12px}
#search-form label{display:grid;flex:1;gap:4px;min-width:0;max-width:42rem}
#query{width:100%;min-width:0}
#result-count{margin-top:8px}
#results .workspace-empty{min-height:4rem}
.project-result{padding-block:12px;border-top:1px solid var(--line);overflow-wrap:anywhere}
.project-result:first-child{margin-top:10px}
.project-result pre{margin:4px 0 0;font:inherit;white-space:pre-wrap}
#pagination{margin-top:8px;align-items:center}
</style></head><body data-instance="${instance}">
${renderWorkspaceHeader("Specwright", "Workspace / Jira Project Search", "")}
<main class="workspace-wrap">
  <h1>Jira Project Search</h1>
  <section class="workspace-panel" aria-labelledby="scope-heading">
    <h2 id="scope-heading">Download scope</h2>
    <dl>
      <div><dt>Jira site</dt><dd id="site"></dd></div>
      <div><dt>Saved account</dt><dd id="account"></dd></div>
      <div><dt>Fields</dt><dd id="fields"></dd></div>
    </dl>
    <form id="scope-form">
      <fieldset id="scope-fields" aria-label="Project and date range" disabled>
        <label>Project key <input id="project" maxlength="64" placeholder="e.g. SHOP" autocomplete="off" required></label>
        <label>Updated from (inclusive) <input id="from" type="date" required></label>
        <label>Updated until (exclusive) <input id="until" type="date" required></label>
        <label>Time zone <input id="timezone" maxlength="100" autocomplete="off" aria-describedby="timezone-note" required></label>
      </fieldset>
      <p id="timezone-note" class="workspace-status">The default is your local time zone. Change it if needed to match your Jira profile.</p>
      <div class="workspace-actions">
        <button id="download" type="submit" class="workspace-action workspace-action--primary" disabled>Download</button>
        <button id="refresh" type="button" class="workspace-action" hidden>Refresh downloaded scope</button>
        <button id="cancel" type="button" class="workspace-action" hidden>Cancel download</button>
      </div>
    </form>
    <p id="notice" class="workspace-status" role="status">Checking saved Jira connection…</p>
  </section>
  <section id="snapshot-panel" class="workspace-panel" aria-labelledby="snapshot-heading" hidden>
    <h2 id="snapshot-heading">Downloaded snapshot</h2>
    <p id="snapshot" class="workspace-status" role="status"></p>
    <form id="search-form" role="search">
      <label>Search snapshot <input id="query" type="search" maxlength="${projectQueryLimit}" placeholder="Words, issue key or criterion ID" autocomplete="off" required></label>
      <button id="search" type="submit" class="workspace-action workspace-action--primary">Search</button>
    </form>
    <p id="result-count" class="workspace-status" role="status"></p>
    <div id="results"></div>
    <nav id="pagination" class="workspace-actions" aria-label="Search result pages" hidden>
      <button id="previous" type="button" class="workspace-action">Previous</button>
      <span id="page" class="workspace-status"></span>
      <button id="next" type="button" class="workspace-action">Next</button>
    </nav>
  </section>
</main>
<script nonce="${instance}" src="${escapeHtml(script.toString())}"></script>
</body></html>`;
}
