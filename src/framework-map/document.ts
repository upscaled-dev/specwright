import * as vscode from "vscode";
import { renderWorkspaceHeader, workspaceWebviewStyles } from "../ui/workspace-webview";
import { contentSecurityPolicy, createNonce, escapeHtml } from "../utils/webview";
import { maxEvidenceDepth } from "./retrieval";

export function mapDocument(webview: vscode.Webview, extensionUri: vscode.Uri): string {
  const nonce = createNonce();
  const script = webview.asWebviewUri(vscode.Uri.joinPath(extensionUri, "dist", "framework-map.js"));
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="${escapeHtml(contentSecurityPolicy(nonce))} connect-src 'none'; base-uri 'none'; form-action 'none';">
<title>Framework Map</title>
<style>${workspaceWebviewStyles}
[hidden]{display:none!important}
body{display:flex;flex-direction:column;min-height:100dvh}
.workspace-wrap{padding-inline:18px}
#controls,.row,footer,.actions{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
#controls{padding:12px 18px;border-bottom:1px solid var(--line)}
#controls button{min-height:34px}
#controls #example{display:grid;text-align:left;min-width:150px;max-width:min(340px,100%)}
#example span,#example small{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
small,.muted{font-size:12px;color:var(--muted)}
#flow[aria-pressed=true],#usage[aria-pressed=true],#steps button[aria-pressed=true],#setup button[aria-pressed=true]{background:var(--vscode-list-activeSelectionBackground,#214d74);color:var(--vscode-list-activeSelectionForeground,#fff)}
#notice,#banner{margin:0;padding:8px 18px;overflow-wrap:anywhere;background:var(--panel);color:var(--warning-text)}
#notice:empty,#banner:empty{display:none}
#board{display:grid;grid-template-columns:minmax(0,1fr) minmax(260px,26%);flex:1}
#board.collapsed{grid-template-columns:minmax(0,1fr)}
#board.collapsed aside{display:none}
#map{min-width:0;display:flex;flex-direction:column;background:#131923;color:#e6edf8}
#map header{padding:18px;display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap}
#map header div:first-child{flex:1;min-width:min(180px,100%)}
#map h2,#inspector h2{overflow-wrap:anywhere;margin:0 0 4px;font-size:17px}
#summary{color:#b4c3d8;font-size:12px}
#canvas{overflow:auto;flex:1;min-height:300px;height:0;display:flex}
#canvas svg{display:block;flex:none;margin:auto}
#canvas g[role]{cursor:pointer}
#canvas g[role]:hover rect,#canvas g[role]:focus-visible rect{stroke:#9bc8ff;stroke-width:3}
#canvas g[role]:focus{outline:none}
#inspector{height:0;min-height:100%;overflow:auto;border-left:1px solid var(--line);padding:16px;background:var(--panel);overflow-wrap:anywhere}
#inspector h3,dialog h3{margin:18px 0 8px;font-size:13px}
#kind{text-transform:uppercase;letter-spacing:1px;font-size:11px;color:var(--blue);font-weight:600;margin-bottom:8px}
#source{color:var(--vscode-textLink-foreground,var(--blue));padding:3px 0;text-align:left;background:none;border:0;overflow-wrap:anywhere}
#snippet{padding:10px;font-size:12px;white-space:pre-wrap;overflow-wrap:anywhere;background:var(--surface);border-radius:6px}
#related button,#steps button,#setup button,#results button,.snapshot-row{display:grid;gap:3px;width:100%;margin:5px 0;text-align:left;padding:8px 10px;overflow-wrap:anywhere}
#related,#steps,#setup{max-height:42vh;overflow:auto}
#find{margin-left:auto}
#root{max-width:min(300px,100%)}
#empty{margin:25px auto;padding:18px;max-width:600px}
footer{border-top:1px solid var(--line);padding:8px 18px;justify-content:space-between}
dialog{color:var(--ink);background:var(--panel);border:1px solid var(--line);border-radius:10px;padding:18px;width:min(540px,95vw);max-height:92dvh}
dialog::backdrop{background:#04080fb3}
dialog h2{margin:0;font-size:18px}
.actions{justify-content:flex-end;margin-top:16px}
#picker{width:min(650px,95vw)}
#query{width:100%;margin:12px 0}
#results{height:min(440px,46dvh);overflow:auto}
#pager{justify-content:space-between;margin-top:10px}
#storage code{overflow-wrap:anywhere}
#storage p{overflow-wrap:anywhere}
fieldset{display:grid;gap:10px;margin:12px 0;border:1px solid var(--line);border-radius:6px}
label{display:flex;align-items:baseline;gap:6px}
@media(max-width:800px){
 #board{grid-template-columns:100%}
 #inspector{height:auto;min-height:0;max-height:44vh;border-top:1px solid var(--line)}
 #canvas{min-height:260px}#map header{padding:12px}
 #controls,.workspace-wrap{padding-inline:12px}#find{margin-left:0}
}
</style></head><body>
${renderWorkspaceHeader("Specwright", "Automation / Framework Map", '<select id="root" aria-label="Workspace folder" hidden></select><button id="refresh" class="workspace-action">Refresh</button><button id="storage-open" class="workspace-action">Storage</button>')}
<nav id="controls" aria-label="Framework map controls" hidden>
  <button id="flow">Scenario flow</button><button id="usage">Used by</button>
  <button id="example" aria-haspopup="dialog"><span></span><small></small></button>
  <button id="gherkin">Gherkin → Code</button><button id="export" aria-haspopup="dialog">Export</button>
  <button id="find">Find a node</button><button id="toggle">Inspector</button>
</nav>
<p id="banner"></p><p id="notice" role="status">Reading local features…</p>
<div id="empty" hidden><h2>No scenarios to display</h2><p>Check the selected folder and feature file pattern, then refresh.</p></div>
<main id="board" hidden>
  <section id="map">
    <header><div><h2 id="heading"></h2><div id="summary"></div></div>
      <div class="row"><button id="all-usage" hidden>Browse all usages</button>
      <button id="out" aria-label="Zoom out">−</button><button id="fit">Fit</button><button id="in" aria-label="Zoom in">+</button></div>
    </header>
    <div id="canvas" aria-label="Framework graph" tabindex="0"></div>
  </section>
  <aside id="inspector">
    <div id="kind"></div><h2 id="title"></h2>
    <button id="source"></button><p id="source-unavailable" class="muted" hidden></p><pre id="snippet"></pre>
    <div id="related"></div><button id="all-related" hidden>Browse all connections</button>
    <h3>Gherkin → Code</h3><div id="steps"></div><button id="all-steps" hidden>Browse all steps</button>
    <section id="scenario-setup" hidden><h3>Hooks and fixtures</h3>
      <div id="setup"></div><button id="all-setup" hidden>Browse all setup</button>
    </section>
    <p class="muted">Static matches in saved files. Dynamic calls may be missing.</p>
  </aside>
</main>
<footer class="muted"><span id="counts"></span><span>Offline · Source relationships</span></footer>
<dialog id="picker" aria-labelledby="picker-title">
  <h2 id="picker-title"></h2><input type="search" id="query" aria-label="Search by name or file and line" placeholder="Search titles or enter file:line" maxlength="256" autocomplete="off" spellcheck="false" autofocus>
  <div id="evidence-options" hidden>
    <label><input id="evidence" type="checkbox"> Include callers and dependencies</label>
    <p id="evidence-info" class="muted" hidden>Up to 8 text matches and ${maxEvidenceDepth} links in either direction. JSON includes labels, paths and line numbers. Review before sharing.</p>
  </div>
  <p id="search-summary" class="muted" role="status" hidden></p>
  <div id="results"></div><div class="row" id="pager">
    <button id="first">First</button><button id="prev">Previous</button><span id="page" role="status"></span>
    <button id="next">Next</button><button id="last">Last</button>
  </div>
  <div class="actions"><button id="export-evidence" class="workspace-action--primary" hidden>Export evidence…</button><button id="picker-close">Close</button></div>
</dialog>
<dialog id="export-form" aria-labelledby="export-title">
  <h2 id="export-title">Export graph</h2>
  <p id="scope"></p>
  <fieldset><legend>Format and scope</legend>
    <label><input type="radio" name="format" value="svg" checked> SVG diagram of this view</label>
    <label><input type="radio" name="format" value="view"> JSON for this view</label>
    <label><input type="radio" name="format" value="full"> Full workspace folder graph (JSON)</label>
  </fieldset>
  <p>Includes labels, example values, source locations and API paths. Review before sharing. Source previews are excluded.</p>
  <div class="actions"><button id="export-close">Cancel</button><button class="workspace-action--primary" id="export-save">Save as…</button></div>
</dialog>
<dialog id="storage" aria-labelledby="storage-title">
  <h2 id="storage-title">Graph storage</h2>
  <p id="destination"></p><p id="storage-counts" class="muted"></p>
  <p>Save the full graph with labels, example values, source locations and API paths. Source previews are excluded. Review before committing. This leaves capabilities.json untouched.</p>
  <p id="status" role="status"></p>
  <label id="confirm" hidden><input id="replace" type="checkbox"> Replace the previously checked graph</label>
  <div class="row"><button id="check">Check again</button><button id="browse">Browse saved graph</button><button id="save" class="workspace-action--primary">Save graph</button></div>
  <h3>Local cache</h3>
  <label><input type="checkbox" id="cache"> Keep a private copy and last scenario in VS Code workspace storage</label>
  <p class="muted">Updates on refresh. Turn off to clear the local copy.</p>
  <div class="actions"><button id="storage-close">Close</button></div>
</dialog>
<script nonce="${nonce}" src="${escapeHtml(script.toString())}"></script>
</body></html>`;
}
