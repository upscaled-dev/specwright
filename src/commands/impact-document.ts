import * as vscode from "vscode";
import { renderWorkspaceHeader, workspaceWebviewStyles } from "../ui/workspace-webview";
import { contentSecurityPolicy, escapeHtml } from "../utils/webview";
import { impactTextLimit } from "../webview/impact-protocol";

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
#notice,#warnings{white-space:pre-line;margin-top:10px}
#warnings{color:var(--warning-text)}
#filter{width:100%;margin:14px 0 8px}
.choice{display:flex;gap:10px;align-items:flex-start;padding:8px 4px;cursor:pointer}
.choice:hover{background:var(--vscode-list-hoverBackground)}
input[type=checkbox],input[type=radio]{accent-color:var(--vscode-focusBorder);margin:3px 0}
main small{display:block;color:var(--muted);font-size:12px}
#rows .choice{padding-block:12px;border-top:1px solid var(--line)}
.choice:has(:checked){background:var(--vscode-list-inactiveSelectionBackground)}
.choice:has(:disabled){cursor:default}
#rows{margin:10px 0;max-height:max(15rem,55vh);overflow:auto}
#pages{justify-content:center}
</style></head>
<body data-instance="${escapeHtml(instance)}">
${renderWorkspaceHeader("Specwright", "Automation", "")}
<main class="workspace-wrap">
  <div class="row"><h1>Impact Analysis <span id="badge">Experimental</span></h1>${folders.length === 1 ? scope : ""}</div>
  <p>Find tests by requirement wording. Suggestions can miss affected tests. Keep your full regression suite enabled.</p>
  <form id="search" class="workspace-panel">
    ${folders.length > 1 ? scope : ""}
    <label for="requirement">Requirement wording</label>
    <textarea id="requirement" maxlength="${impactTextLimit}" rows="3" required aria-describedby="limit" placeholder="Example: Review payment by card"></textarea>
    <div class="row">
      <small id="limit">Up to 100 words and 2,048 characters. Uses saved files.</small>
      <button class="workspace-action workspace-action--primary" id="analyze" disabled>Find tests</button>
    </div>
  </form>
  <p id="notice" role="status"></p>
  <section id="results" class="workspace-panel" aria-labelledby="heading" hidden>
    <div class="row">
      <h2 id="heading" tabindex="-1">Suggested tests</h2>
      <button id="review" type="button" class="workspace-action workspace-action--primary" disabled>Review selection</button>
    </div>
    <p id="warnings" role="status"></p>
    <input type="search" id="filter" aria-label="Filter tests by name or file" placeholder="Filter tests by name or file">
    <div class="row">
      <p id="counts" class="workspace-status" role="status"></p>
      <button id="clear" type="button" class="workspace-action workspace-action--quiet" disabled>Clear selection</button>
    </div>
    <div id="rows"></div>
    <nav id="pages" class="row" aria-label="Result pages">
      <button id="previous">Previous</button><span id="page"></span><button id="next">Next</button>
    </nav>
  </section>
</main>
<script nonce="${instance}" src="${escapeHtml(script.toString())}"></script>
</body></html>`;
}
