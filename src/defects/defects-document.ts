import { contentSecurityPolicy, escapeHtml } from "../utils/webview";
import { renderWorkspaceHeader, workspaceWebviewStyles } from "../ui/workspace-webview";
import { DEFECT_DESCRIPTION_LIMIT, DEFECT_SUMMARY_LIMIT, DEFECT_TEXT_LIMIT } from "../webview/defects-protocol";

const markdownFormats = [
  ["heading", "Heading level 2", "H2"], ["bold", "Bold", "B"], ["italic", "Italic", "<i>I</i>"],
  ["bullet-list", "Bulleted list", "• List"], ["numbered-list", "Numbered list", "1. List"],
  ["inline-code", "Inline code", "&lt;/&gt;"], ["code-block", "Code block", "{ }"],
] as const;

function markdownToolbar(label: string, target?: "template"): string {
  const targetAttribute = target ? ` data-markdown-target="${target}"` : "";
  const buttons = markdownFormats.map(([format, title, text]) => (
    `<button type="button"${targetAttribute} data-markdown-format="${format}" title="${title}" aria-label="${title}">${text}</button>`)).join("");
  return `<div${target ? "" : " id=\"description-formatting\""} class="markdown-toolbar" role="toolbar" aria-label="${label}">${buttons}</div>`;
}

export function renderDefectsDocument(script: string, nonce: string): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="${contentSecurityPolicy(nonce)} img-src data:; media-src data:;">
<title>Defects</title>
<style>${workspaceWebviewStyles}
  [hidden] { display: none !important }
  body { min-width: 310px; height: 100vh; overflow: hidden; display: flex; flex-direction: column }
  .workspace-header .workspace-wrap { padding-inline: 16px }
  .workspace-header, .defects-toolbar, footer { flex: 0 0 auto }
  .workspace-header .workspace-actions { min-width: 0 }
  #connection { min-width: 0; max-width: 100%; overflow-wrap: anywhere; white-space: normal; text-align: left }
  .defects-toolbar { background: var(--surface); border-bottom: 1px solid var(--line) }
  .defects-toolbar-wrap { display: flex; align-items: center; gap: 12px; flex-wrap: wrap; max-width: 1500px; margin: auto; padding: 12px 16px }
  .defects-title, .defects-filters, #defects-tabs, nav { display: flex; align-items: center; gap: 6px; flex-wrap: wrap }
  .defects-title { flex: 1 1 19rem }
  .defects-filters { flex: 2 1 34rem }
  .defects-filters input { width: min(28em, 100%); flex: 1 1 14rem }
  h1 { margin: 0 8px 0 0; font-size: 24px; line-height: 1.2; letter-spacing: -.6px }
  h2 { margin: 0 0 2px; font-size: 17px; letter-spacing: -.3px }
  h3 { margin: 12px 0 4px; font-size: 14px }
  p { margin: 8px 0 }
  #tracking-config { max-width: 1500px; margin: 10px auto 0; padding-inline: 16px }
  #defects-content { flex: 1 1 auto; min-height: 0; overflow: auto }
  #failed-view, #tracked-view { display: grid; gap: 14px; max-width: 1500px; min-height: 100%; margin: auto; padding: 14px 16px }
  #failed-view { grid-template-columns: minmax(205px, 26%) minmax(280px, 40%) minmax(230px, 1fr) }
  #tracked-view { grid-template-columns: minmax(270px, 59%) minmax(250px, 1fr) }
  #failed-view > .workspace-panel, #tracked-view > .workspace-panel { margin-top: 0 }
  aside.workspace-panel { background: var(--vscode-sideBar-background, var(--panel)) }
  #runs, #failures { overflow-y: auto; scrollbar-gutter: stable }
  #runs { max-height: 32vh }
  #failures { max-height: 37vh }
  .bar { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; margin-bottom: 10px }
  .bar h2, .bar label { flex: 1 }
  #tracked-filters { flex-wrap: wrap }
  #tracked-filters > *, .fields > * { min-width: 0 }
  #tracked-filters input, #tracked-filters select { flex: 1 1 10rem; max-width: 100% }
  #tracked-list { max-height: min(34rem, 50vh); overflow: auto; scrollbar-gutter: stable }
  #tracked-list .row { border-bottom: 1px solid var(--line) }
  #tracked-sync { margin-inline-start: auto }
  #tracked-details h2 { margin-block: 10px }
  #tracked-title, #tracked-metadata dd, #tracked-cases { overflow-wrap: anywhere }
  #tracked-details dl { display: grid; grid-template-columns: auto 1fr; gap: 6px 16px }
  #tracked-details dd { margin: 0 }
  #verification-comparison { display: flex; flex-wrap: wrap; gap: 16px }
  #verification-comparison > div { flex: 1 1 200px; min-width: 0 }
  #verification-comparison pre { white-space: pre-wrap; overflow-wrap: anywhere }
  #tracked-activity li { margin-bottom: 8px }
  #associated-defects { padding-block: 8px; border-block-start: 1px solid var(--line) }
  #associated-defects .row { border: 1px solid var(--line) }
  button[aria-pressed="true"] { color: var(--vscode-button-foreground,#fff); background: var(--vscode-button-background,var(--teal)); border-color: transparent }
  button[aria-pressed="true"]:enabled:hover { background: var(--vscode-button-hoverBackground,var(--teal)) }
  button.text { padding-inline: 4px; color: var(--vscode-textLink-foreground,var(--teal)); background: transparent; border-color: transparent }
  button.row { display: grid; width: 100%; gap: 5px; margin: 2px 0; padding: 7px 10px; overflow-wrap: anywhere; text-align: left; background: transparent; border-color: transparent }
  button.row:enabled:hover { background: var(--vscode-list-hoverBackground,#edf3f8) }
  button.row.selected { color: var(--vscode-list-activeSelectionForeground); background: var(--vscode-list-activeSelectionBackground); border-inline-start: 4px solid var(--focus) }
  button.row.selected:enabled:hover { background: var(--vscode-list-activeSelectionBackground) }
  button.row.failure { border-bottom-color: var(--line) }
  button.row.failure .rowTitle::before { content: "⊗"; margin-inline-end: 7px; color: var(--red); font-size: 1.15em }
  button.row.failure .rowStatus[data-accent="true"] { color: var(--vscode-textLink-foreground,var(--teal)) }
  button.row.selected .rowStatus[data-accent="true"] { color: inherit }
  button.row.selected .rowStatus.failed { color: inherit }
  .run-choice { display: flex; align-items: center }
  .rowTitle { font-weight: 600 }
  .muted { color: var(--muted) }
  .failed { color: var(--failure-text) }
  #context, #failed-step, #check-jira { overflow-wrap: anywhere }
  label.field { display: grid; gap: 4px; margin-bottom: 10px; font-weight: 600 }
  label.field input, label.field textarea { width: 100%; font-weight: 400 }
  .fields { display: grid; grid-template-columns: 1fr 1fr; gap: 12px }
  .review-nav { justify-content: space-between }
  .review-nav span { white-space: nowrap }
  #description { display: block; width: 100%; min-height: 15em; resize: vertical }
  .markdown-toolbar { display: flex; flex-wrap: wrap; gap: 4px; margin: -4px 0 8px }
  .markdown-toolbar button { min-width: 30px; padding-inline: 7px }
  .preview { padding: 8px; overflow-wrap: anywhere; border: 1px solid var(--line); border-radius: 4px }
  .preview p, .preview li { white-space: pre-wrap }
  .preview li p { margin: 0 }
  .preview pre { padding: 8px; overflow-x: auto; background: var(--vscode-textCodeBlock-background,var(--surface)) }
  details > summary { cursor: pointer }
  #screenshot, #video { display: block; width: 100%; max-height: 40vh; object-fit: contain; border: 1px solid var(--line); border-radius: 4px }
  #file-text { max-height: 40vh; overflow: auto; white-space: pre-wrap; overflow-wrap: anywhere }
  #evidence-list > div { display: flex; align-items: center; gap: 6px; min-height: 30px; box-shadow: 0 1px 0 var(--line) }
  #evidence-list button { min-width: 0; overflow: hidden; text-align: left; text-overflow: ellipsis }
  #evidence-list span { flex-shrink: 0; margin-inline-start: auto; color: var(--muted) }
  #error { max-height: 12em; overflow: auto; color: var(--failure-text); white-space: pre-wrap; overflow-wrap: anywhere }
  hr { margin: 16px 0; border: 0; border-top: 1px solid var(--line) }
  footer { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; padding: 10px 16px; background: var(--panel); border-top: 1px solid var(--line) }
  #status { flex: 1; min-width: 12rem; color: var(--muted) }
  dialog { width: min(580px,90vw); padding: 16px; color: var(--ink); background: var(--panel); border: 1px solid var(--line) }
  dialog::backdrop { background: #0007 }
  dialog textarea { width: 100%; min-height: 14em }
  #image-dialog { width: max-content; max-width: 92vw }
  #image-dialog img { display: block; max-width: 88vw; max-height: 76vh; margin-bottom: 12px; object-fit: contain }
  @media (max-width: 850px) { #failed-view { grid-template-columns: minmax(200px,32%) 1fr } #evidence { grid-column: 2 } #failed-view > aside { grid-row: span 2 } }
  @media (max-width: 700px) { #tracked-view { grid-template-columns: 1fr } #tracked-filters > * { flex-basis: 100% } }
  @media (max-width: 570px) { .workspace-header .workspace-wrap,.defects-toolbar-wrap,#failed-view,#tracked-view { padding-inline: 12px } .workspace-header .workspace-actions { width: 100% } .defects-title,.defects-filters { flex-basis: 100% } .defects-filters input { min-width: 100% } #failed-view,#tracked-view { display: block; min-height: auto } #failed-view > *,#tracked-view > * { margin-bottom: 12px } .fields { grid-template-columns: 1fr } }
  @media (max-width: 570px), (max-height: 600px) { body { display: block; height: auto; min-height: 100vh; overflow: visible } #defects-content { min-height: 0; overflow: visible } }
  @media print { body { height: auto; overflow: visible } #defects-content { overflow: visible } .defects-toolbar,.workspace-header .workspace-actions,footer,dialog { display: none!important } #failed-view,#tracked-view { display:grid; padding:0 } aside,section { border:0 } }
  @media(forced-colors:active) { button.row.selected { border-inline-start-color:CanvasText } button[aria-pressed="true"] { font-weight: 700; text-decoration: underline; text-decoration-thickness: 2px } button:focus-visible,input:focus-visible,select:focus-visible,textarea:focus-visible { outline-color: Highlight!important } }
</style>
</head>
<body>
${renderWorkspaceHeader("Specwright", "Quality / Defects", `<button id="connection" class="workspace-action workspace-action--quiet">Connect Jira Cloud</button><button id="disconnect" class="workspace-action workspace-action--quiet" hidden>Disconnect Jira</button>`)}
<header class="defects-toolbar">
  <div class="defects-toolbar-wrap">
    <div class="defects-title"><h1>Defects</h1>
      <nav id="defects-tabs" aria-label="Defects views" hidden>
        <button id="failed-tab" aria-pressed="true">Failed runs</button>
        <button id="tracked-tab" aria-pressed="false">Tracked defects</button>
      </nav>
    </div>
    <div class="defects-filters" aria-label="Failed run filters">
      <input id="search" type="search" aria-label="Search runs or scenarios" placeholder="Search runs or scenarios">
      <select id="run-status" aria-label="Run status">
        <option value="failed">Failed runs</option><option value="all">All runs</option><option value="passed">Passed runs</option>
        <option value="partial">Incomplete runs</option><option value="cancelled">Cancelled runs</option>
      </select>
      <select id="date-range" aria-label="Date range">
        <option value="0">All dates</option><option value="1">Today</option><option value="7">Last 7 days</option><option value="30">Last 30 days</option>
      </select>
    </div>
  </div>
</header>
<div id="defects-content">
<p id="tracking-config" class="muted" hidden>Set a valid Defects suite ID and Jira project list in workspace settings to enable tracking.</p>
<main id="failed-view">
  <aside class="workspace-panel">
    <div class="bar"><h2>Run history</h2><button id="manage-runs" class="text" aria-pressed="false">Manage runs</button></div>
    <p id="history-full" class="muted" hidden>History is full. Clean up a saved run to record another.</p>
    <p id="unreadable-runs" class="muted" hidden>Some saved runs are unreadable. Use Manage runs to clean them up.</p>
    <div id="runs" aria-label="Recorded runs"></div>
    <div class="bar" id="management-actions" hidden>
      <button class="text" id="remove-selected" disabled>Clean up selected runs…</button>
      <button class="text" id="remove-unreadable" hidden>Clean up unreadable runs…</button>
    </div>
    <div class="bar" id="run-actions" hidden>
      <button class="text" id="pin">Pin run</button>
      <button class="text" id="remove">Clean up run…</button>
    </div>
    <hr>
    <div class="bar">
      <h2 id="failure-heading">Failures</h2>
      <select id="failure-status" aria-label="Defect status">
        <option value="all">All defects</option><option>Unreported</option><option>Draft</option><option>Created</option><option>Linked</option><option>Check Jira</option>
      </select>
    </div>
    <div id="failures" aria-label="Run failures"></div>
  </aside>
  <section id="review" class="workspace-panel" aria-label="Review bug">
    <div class="bar"><h2 id="review-heading" tabindex="-1">Review bug</h2><button id="previous" aria-label="Previous failure">‹</button><span id="position"></span><button id="next" aria-label="Next failure">›</button></div>
    <p id="empty-review" class="workspace-empty muted">Select a failed run to review a bug.</p>
    <div id="review-fields" hidden>
      <p id="context" class="muted"></p>
      <div id="associated-defects" hidden>
        <h3>Associated defects</h3>
        <p id="associated-notice" class="muted" role="status"></p>
        <div id="associated-list"></div>
        <button id="clear-associated" class="text" hidden>Clear selected issue</button>
      </div>
      <div class="bar" id="modes" aria-label="Jira action">
        <button id="new-bug" aria-pressed="true">New bug</button><button id="link-mode" aria-pressed="false">Link existing</button>
      </div>
      <div class="fields" id="jira-fields">
        <label class="field">Project<input id="project" maxlength="64" placeholder="Project key"></label>
        <label class="field">Priority<input id="priority" maxlength="100" placeholder="Jira default"></label>
      </div>
      <label class="field" id="issue-field" hidden>Issue key<input id="issue" maxlength="90" placeholder="SHOP-123"></label>
      <p id="association" hidden><button id="open-issue" class="text"></button> <span id="tracking-receipt"></span>
        <button id="share-with-team" class="text" hidden>Share with team</button>
        <button id="keep-local" class="text" hidden>Keep local association</button></p>
      <p id="check-jira" class="muted" hidden>Check the original Jira site, <span id="check-jira-site"></span>, for the bug.
        If you find it, connect to that site and use Link existing to save its issue key. If you find no bug, release the failure to create it again.
        <button id="release-create" class="text">Release this failure…</button></p>
      <div class="bar"><span>Automated test failure</span><button id="template" class="text">Edit template</button></div>
      <label class="field">Summary<input id="summary" maxlength="${DEFECT_SUMMARY_LIMIT}"></label>
      <div class="bar"><label for="description">Description (Markdown)</label><button id="edit-view" aria-pressed="true">Edit</button><button id="preview-view" aria-pressed="false">Preview</button></div>
      ${markdownToolbar("Description formatting")}
      <textarea id="description" maxlength="${DEFECT_DESCRIPTION_LIMIT}" aria-describedby="description-example-hint"></textarea>
      <p id="description-example-hint" class="muted" hidden>Replace the Impact example with your own details. The unchanged example is omitted from the report.</p>
      <div id="description-preview" class="preview" aria-label="Description preview" hidden></div>
    </div>
  </section>
  <section id="evidence" class="workspace-panel" aria-label="Evidence">
    <div class="bar"><h2>Evidence</h2><button id="add" class="text" hidden>Add files…</button></div>
    <img id="screenshot" alt="" hidden>
    <button id="enlarge-evidence" class="text" hidden>Enlarge screenshot</button>
    <video id="video" controls aria-label="Evidence video" hidden></video>
    <pre id="file-text" aria-label="Evidence text preview" hidden></pre>
    <p id="preview-message" class="muted"></p>
    <div id="evidence-list"></div>
    <p id="evidence-total" class="muted"></p>
    <div id="failure-info" hidden>
      <hr><h2>Failed step</h2>
      <p id="failed-step"></p><button class="text" id="source"></button>
      <pre id="error"></pre>
    </div>
  </section>
</main>
<main id="tracked-view" hidden>
  <section class="workspace-panel" aria-label="Tracked defect list">
    <div id="tracked-filters" class="bar">
      <input id="tracked-search" type="search" aria-label="Search tracked defects" placeholder="Search by key, summary or case">
      <select id="tracked-project" aria-label="Jira project"><option value="">All projects</option></select>
      <select id="tracked-status" aria-label="Jira status"><option value="">All statuses</option></select>
      <select id="tracked-owner" aria-label="Jira assignee"><option value="">All assignees</option></select>
    </div>
    <div class="bar"><span id="tracked-count"></span><span id="tracked-sync" class="muted"></span><button id="tracked-refresh">Refresh</button></div>
    <p id="tracked-notice" class="muted" role="status"></p>
    <div id="tracked-list"></div>
  </section>
  <aside id="tracked-details" class="workspace-panel" aria-label="Tracked defect detail">
    <p id="tracked-empty" class="workspace-empty muted">Select a defect to review its Jira activity.</p>
    <div id="tracked-detail" hidden>
      <div class="bar"><button id="tracked-open" class="text"></button><span id="tracked-issue-status"></span><button id="tracked-transition">Update status</button></div>
      <h2 id="tracked-title"></h2>
      <dl id="tracked-metadata"></dl>
      <hr><h3>Associated cases</h3>
      <ul id="tracked-cases"></ul>
      <p id="tracked-local" class="muted"></p><button id="tracked-review" class="text" hidden>Review failure</button>
      <button id="tracked-verify" disabled>Verify fix</button>
      <button id="tracked-verify-cancel" hidden>Cancel verification</button>
      <p id="verification-status" role="status"></p>
      <div id="verification-comparison" hidden>
        <div><h3>Original failure</h3><div id="verification-original"></div></div>
        <div><h3>Verification run</h3><div id="verification-current"></div></div>
      </div>
      <hr><h3>Jira activity</h3>
      <p id="tracked-activity-notice" class="muted"></p>
      <ul id="tracked-activity"></ul>
    </div>
  </aside>
</main>
</div>
<footer>
  <button id="copy" class="workspace-action" disabled>Copy</button><button id="export" class="workspace-action" disabled>Export…</button>
  <span id="status" role="status"></span>
  <button id="submit" class="workspace-action workspace-action--primary" disabled>Create bug</button>
</footer>
<dialog id="template-dialog" aria-labelledby="template-heading">
  <h2 id="template-heading">Edit defect template</h2>
  <p>Use {{scenario}}, {{steps}}, {{expected}}, {{actual}}, {{context}}, {{project}}, or {{environment}}. A blank template restores the default.</p>
  ${markdownToolbar("Template formatting", "template")}
  <label class="field">Template (Markdown)<textarea id="template-text" maxlength="${DEFECT_TEXT_LIMIT}"></textarea></label>
  <details id="template-preview-toggle"><summary>Preview template</summary>
    <div id="template-preview" class="preview" aria-label="Template preview"></div>
  </details>
  <form method="dialog" class="bar"><button>Cancel</button><button id="save-template" type="button" class="workspace-action workspace-action--primary">Save template</button></form>
</dialog>
<dialog id="image-dialog" aria-label="Screenshot preview">
  <img id="enlarged-screenshot" alt="">
  <form method="dialog"><button>Close preview</button></form>
</dialog>
<script nonce="${escapeHtml(nonce)}" src="${escapeHtml(script)}"></script>
</body></html>`;
}
