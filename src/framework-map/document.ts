import * as vscode from "vscode";
import { renderWorkspaceHeader, workspaceWebviewStyles } from "../ui/workspace-webview";
import { contentSecurityPolicy, createNonce, escapeHtml } from "../utils/webview";
import { DIAGRAM_FILTERS } from "../webview/framework-map-protocol";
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
body{display:flex;flex-direction:column;height:100dvh}
#controls,.row,footer,.actions{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
#controls{padding-block:12px;border-bottom:1px solid var(--line)}
#controls button{min-height:34px}
#controls #example{display:grid;text-align:left;min-width:150px;max-width:min(340px,100%)}
#diagram-filters{display:flex;flex-wrap:wrap;align-items:center;gap:8px 16px;margin:8px var(--workspace-gutter)}
#example span,#example small{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
small,.muted{font-size:12px;color:var(--muted)}
#flow[aria-pressed=true],#usage[aria-pressed=true],#steps button[aria-pressed=true],#setup button[aria-pressed=true]{background:var(--vscode-list-activeSelectionBackground,#214d74);color:var(--vscode-list-activeSelectionForeground,#fff)}
#steps button[aria-pressed=true]{box-shadow:inset 0 0 0 1px #63dfbd}
#notice,#banner,#scan-status,#snapshot-storage{margin:0;padding-block:8px;overflow-wrap:anywhere;background:var(--panel);color:var(--warning-text)}
#notice:empty,#banner:empty,#snapshot-storage:empty{display:none}
#board{display:grid;grid-template-columns:minmax(0,1fr) minmax(260px,26%);flex:1;min-height:330px}
#board.collapsed{grid-template-columns:minmax(0,1fr)}
#board.collapsed aside{display:none}
#map{min-width:0;min-height:0;display:flex;flex-direction:column;background:#131923;color:#e6edf8}
#map header{padding:18px;display:flex;flex:none;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap;max-height:150px;overflow:auto}
#map header>div:first-child{flex:1;min-width:min(180px,100%)}
#map h2,#inspector h2{overflow-wrap:anywhere;margin:0 0 4px;font-size:17px}
#heading{max-height:2.9em;overflow:auto}
#summary{color:#b4c3d8;font-size:12px}
#canvas{overflow:auto;flex:1;min-height:180px;display:flex}
#canvas svg{display:block;flex:none;margin:auto}
#canvas g[role]{cursor:pointer}
#canvas g[role]:hover rect,#canvas g[role]:focus-visible rect{stroke:#9bc8ff;stroke-width:3}
#canvas g[data-node]:hover,#canvas g[data-node]:focus{opacity:1}
#canvas g[role]:focus{outline:none}
#inspector{height:0;min-height:100%;overflow:auto;border-left:1px solid var(--line);padding:16px;background:var(--panel);overflow-wrap:anywhere}
#inspector h3,dialog h3{margin:18px 0 8px;font-size:13px}
#kind{text-transform:uppercase;letter-spacing:1px;font-size:11px;color:var(--blue);font-weight:600;margin-bottom:8px}
#source{color:var(--vscode-textLink-foreground,var(--blue));padding:3px 0;text-align:left;background:none;border:0;overflow-wrap:anywhere}
#snippet{padding:10px;font-size:12px;white-space:pre-wrap;overflow-wrap:anywhere;background:var(--surface);border-radius:6px}
#related button,#steps button,#setup button,#results button,.snapshot-row{display:grid;gap:3px;width:100%;margin:5px 0;text-align:left;padding:8px 10px;overflow-wrap:anywhere}
#inspector .trace-unrelated{opacity:.45}
#inspector .trace-unrelated:hover,#inspector .trace-unrelated:focus-visible{opacity:1}
@media(prefers-contrast:more){#inspector .trace-unrelated{opacity:1}}
#related,#steps,#setup{max-height:42vh;overflow:auto}
#find{margin-left:auto}
#root{max-width:min(300px,100%)}
#empty{margin-block:25px;padding-block:18px}
footer{border-top:1px solid var(--line);padding-block:8px;justify-content:space-between}
dialog{color:var(--ink);background:var(--panel);border:1px solid var(--line);border-radius:10px;padding:18px;width:min(540px,95vw);max-height:92dvh}
dialog::backdrop{background:#04080fb3}
dialog h2{margin:0;font-size:18px}
.actions{justify-content:flex-end;margin-top:16px}
#picker{width:min(650px,95vw)}
#query{width:100%;margin:12px 0}
#results{height:min(440px,46dvh);overflow:auto}
#pager{justify-content:space-between;margin-top:10px}
#paths-dialog label{display:flex;align-items:baseline;gap:8px;overflow-wrap:anywhere}
#paths-dialog fieldset{min-width:0;max-height:24vh;overflow:auto}
#feature-folders{display:block;width:100%;resize:vertical;color:var(--vscode-input-foreground);background:var(--vscode-input-background);padding:6px}
#paths-error{color:var(--vscode-errorForeground)}
#storage code{overflow-wrap:anywhere}
#storage p{overflow-wrap:anywhere}
fieldset{display:grid;gap:10px;margin:12px 0;border:1px solid var(--line);border-radius:6px}
label{display:flex;align-items:baseline;gap:6px}
@media(max-width:800px){
 #board{grid-template-columns:100%;grid-template-rows:minmax(330px,3fr) minmax(220px,2fr);min-height:550px}
 #board.collapsed{grid-template-rows:minmax(330px,1fr);min-height:330px}
 #inspector{height:auto;min-height:0;border-left:0;border-top:1px solid var(--line)}
 #map header{padding:12px}
 #map header>div:first-child{flex-basis:100%;min-width:0}
 #find{margin-left:0}
}
</style></head><body>
${renderWorkspaceHeader("Specwright", "Automation / Framework Map", '<select id="root" aria-label="Workspace folder" hidden></select><button id="focus" class="workspace-action" aria-haspopup="dialog" hidden>Focus scenario or example</button><button id="paths-open" class="workspace-action" aria-haspopup="dialog" hidden>Scan paths</button><button id="scan" class="workspace-action" hidden>Scan folder</button><button id="refresh" class="workspace-action" hidden>Refresh</button><button id="storage-open" class="workspace-action" disabled>Storage</button><button id="show-logs" class="workspace-action">Show logs</button>')}
<nav id="controls" class="workspace-wrap" aria-label="Framework map controls" hidden>
  <button id="flow">Scenario flow</button><button id="usage">Used by</button>
  <button id="example" aria-haspopup="dialog"><span></span><small></small></button>
  <button id="gherkin">Gherkin → Code</button><button id="export" aria-haspopup="dialog">Export</button>
  <button id="filters" aria-expanded="false" aria-controls="diagram-filters">Filters</button>
  <button id="find">Find a node</button><button id="toggle">Inspector</button>
</nav>
<fieldset id="diagram-filters" hidden><legend>Hide in diagram</legend>
  ${DIAGRAM_FILTERS.map(({ id, label }) => `<label><input type="checkbox" id="${id}"> ${label}</label>`).join("")}
  <button id="reset-filters" disabled>Reset filters</button>
  <small>Dashed lines connect through hidden nodes.</small>
</fieldset>
<p id="banner" class="workspace-wrap"></p><p id="notice" class="workspace-wrap" role="status">Opening Framework Map…</p>
<p id="snapshot-storage" class="workspace-wrap" role="status"></p>
<div id="scan-status" class="workspace-wrap row" hidden><span id="scan-progress" role="status"></span><button id="cancel">Cancel scan</button></div>
<div id="empty" class="workspace-wrap" hidden><h2 id="empty-title"></h2><p id="empty-help"></p></div>
<details id="scan-gaps" class="workspace-wrap" hidden><summary id="scan-gaps-summary"></summary><ul id="scan-gaps-list"></ul></details>
<main id="board" class="workspace-wrap" hidden>
  <section id="map">
    <header><div><h2 id="heading" tabindex="0"></h2><div id="summary"></div></div>
      <div class="row"><button id="all-usage" hidden>Browse all usages</button>
      <button id="out" aria-label="Zoom out">−</button><button id="fit">Fit</button><button id="in" aria-label="Zoom in">+</button></div>
    </header>
    <div id="canvas" aria-label="Framework graph" tabindex="0"></div>
  </section>
  <aside id="inspector">
    <div id="kind"></div><h2 id="title"></h2>
    <button id="source"></button><p id="source-unavailable" class="muted" hidden></p><pre id="snippet"></pre>
    <p id="call-gaps" class="muted" hidden></p>
    <div id="related"></div><button id="all-related" hidden>Browse all connections</button>
    <section id="gherkin-steps"><h3>Gherkin → Code</h3><div id="steps"></div><button id="all-steps" hidden>Browse all steps</button></section>
    <section id="scenario-setup" hidden><h3>Hooks and fixtures</h3>
      <div id="setup"></div><button id="all-setup" hidden>Browse all setup</button>
    </section>
    <p class="muted">Static matches in saved files. Dynamic calls may be missing.</p>
  </aside>
</main>
<footer class="workspace-wrap muted"><span id="counts"></span><span>Offline · Source relationships</span></footer>
<dialog id="paths-dialog" aria-labelledby="paths-title">
  <h2 id="paths-title">Scan paths</h2>
  <label for="paths-source">Source
    <select id="paths-source"><option value="gherkin">Gherkin</option><option value="playwright">Playwright Test</option></select>
  </label>
  <div id="gherkin-paths">
    <p>Choose feature files and the step definitions they use. Include shared steps. The map still follows imports and reads Playwright setup.</p>
    <fieldset><legend>Feature paths</legend><div id="feature-paths"></div></fieldset>
    <div id="folder-options">
      <label for="feature-folders">Feature folders (optional, one relative path per line)</label>
      <textarea id="feature-folders" rows="3" placeholder="apps/shop/ui" spellcheck="false"></textarea>
    </div>
    <fieldset><legend>Step definition paths</legend><div id="step-paths"></div></fieldset>
    <p class="muted">This scan is temporary. Scan the full folder to save or export a map.</p>
  </div>
  <div id="playwright-paths" hidden>
    <label for="playwright-path">Test folder or glob</label>
    <input id="playwright-path" type="text" placeholder="tests or tests/**/*.spec.ts" spellcheck="false">
    <p class="muted">Use a path relative to this workspace folder. A folder scans .spec and .test source files. Use . for the workspace root.</p>
  </div>
  <p id="paths-error" role="alert"></p>
  <div class="row actions"><button id="paths-close">Cancel</button><button id="paths-scan">Scan selected paths</button></div>
</dialog>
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
  <div id="test-discovery-controls" hidden>
    <p class="muted">Load tests from Testing. Its first discovery reads the workspace feature files.</p>
    <button id="load-tests">Load tests</button>
    <p id="test-discovery-status" role="status"></p>
  </div>
  <div class="actions"><button id="export-evidence" class="workspace-action--primary" hidden>Export evidence…</button><button id="picker-close">Close</button></div>
</dialog>
<dialog id="export-form" aria-labelledby="export-title">
  <h2 id="export-title">Export graph</h2>
  <p id="scope"></p>
  <fieldset><legend>Format and scope</legend>
    <label><input type="radio" name="format" value="svg" checked> SVG of this view with all node types</label>
    <label><input type="radio" name="format" value="view"> JSON of this view with all node types</label>
    <label><input type="radio" name="format" value="full"> Full workspace folder graph (JSON)</label>
  </fieldset>
  <p>Includes labels, example values, source locations and API paths. Review before sharing. Source previews are excluded.</p>
  <div class="actions"><button id="export-close">Cancel</button><button class="workspace-action--primary" id="export-save">Save as…</button></div>
</dialog>
<dialog id="storage" aria-labelledby="storage-title">
  <h2 id="storage-title">Graph storage</h2>
  <p id="destination"></p><p id="storage-counts" class="muted"></p>
  <p>Save the full graph with labels, example values, source locations and API paths. Large graphs use compact JSON. Source previews are excluded. Review before committing. This leaves capabilities.json untouched.</p>
  <p id="status" role="status"></p>
  <label id="confirm" hidden><input id="replace" type="checkbox"> Replace the previously checked graph</label>
  <div class="row"><button id="check">Check again</button><button id="browse">Browse saved graph</button><button id="save" class="workspace-action--primary">Save graph</button></div>
  <h3>Local cache</h3>
  <label><input type="checkbox" id="cache"> Keep a private copy and last scenario in VS Code workspace storage</label>
  <p class="muted">Opens read-only and updates when you scan the folder. Turn off to clear the local copy.</p>
  <div class="actions"><button id="storage-close">Close</button></div>
</dialog>
<script nonce="${nonce}" src="${escapeHtml(script.toString())}"></script>
</body></html>`;
}
