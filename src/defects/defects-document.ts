import { contentSecurityPolicy, escapeHtml } from "../utils/webview";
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
<style>
  :root {
    --border: var(--vscode-panel-border, #555);
    --surface: var(--vscode-sideBar-background);
    --muted: var(--vscode-descriptionForeground);
    --link: var(--vscode-textLink-foreground);
    --red: var(--vscode-testing-iconFailed, #dd6666);
  }
  * { box-sizing: border-box }
  [hidden] { display: none !important }
  body { margin: 0; color: var(--vscode-foreground); background: var(--vscode-editor-background);
    font: var(--vscode-font-size) var(--vscode-font-family); min-width: 310px }
  header, footer { display: flex; align-items: center; flex-wrap: wrap; gap: 12px; padding: 12px 16px;
    background: var(--vscode-editor-background); border-bottom: 1px solid var(--border) }
  header { position: sticky; top: 0; z-index: 1 }
  header h1 { font-size: 1.55em; margin: 0 8px 0 0 }
  header input { width: min(28em, 38vw) }
  footer { position: sticky; bottom: 0; border-top: 1px solid var(--border); border-bottom: 0 }
  #status { flex: 1; color: var(--muted) }
  #connection { margin-inline-start: auto }
  nav { display: flex; align-items: center; gap: 6px }
  #tracked-view { grid-template-columns: minmax(270px, 59%) minmax(250px, 1fr) }
  #tracked-list .row { border-bottom: 1px solid var(--border) }
  #tracked-filters { flex-wrap: wrap }
  #tracked-sync { margin-inline-start: auto }
  #tracked-details h2 { margin-block: 10px }
  #tracked-details dl { display: grid; grid-template-columns: auto 1fr; gap: 6px 16px }
  #tracked-details dd { margin: 0 }
  #verification-comparison { display: flex; flex-wrap: wrap; gap: 16px }
  #verification-comparison > div { flex: 1 1 200px; min-width: 0 }
  #verification-comparison pre { white-space: pre-wrap; overflow-wrap: anywhere }
  #tracked-activity li { margin-bottom: 8px }
  #associated-defects { border-block-start: 1px solid var(--border); padding-block: 8px }
  #associated-defects .row { border: 1px solid var(--border) }
  main { display: grid; grid-template-columns: minmax(205px, 26%) minmax(280px, 40%) minmax(230px, 1fr);
    min-height: calc(100vh - 104px) }
  aside, section { min-width: 0; padding: 14px 16px; border-right: 1px solid var(--border) }
  aside { background: var(--surface) }
  #runs, #failures { overflow-y: auto; scrollbar-gutter: stable }
  #runs { max-height: 32vh }
  #failures { max-height: 37vh }
  section:last-child { border-right: 0 }
  .bar { display: flex; align-items: center; gap: 8px; margin-bottom: 10px }
  .bar h2, .bar label { flex: 1 }
  h2 { font-size: 1.3em; margin: 0 0 2px }
  h3 { font-size: 1em; margin: 12px 0 4px }
  p { margin: 8px 0 }
  button, input, select, textarea { font: inherit }
  button, input, select, textarea { border: 1px solid var(--vscode-input-border, var(--border)); border-radius: 4px; min-height: 28px }
  input, select, textarea { color: var(--vscode-input-foreground); background: var(--vscode-input-background); padding: 5px 8px; min-width: 0 }
  button { color: var(--vscode-button-secondaryForeground, var(--vscode-foreground)); background: var(--vscode-button-secondaryBackground);
    padding: 4px 10px; cursor: pointer }
  button:hover { background: var(--vscode-button-secondaryHoverBackground, var(--vscode-list-hoverBackground)) }
  button.primary, button[aria-pressed="true"] { background: var(--vscode-button-background); color: var(--vscode-button-foreground) }
  button.primary:hover { background: var(--vscode-button-hoverBackground) }
  button:disabled { opacity: .55; cursor: default }
  input:focus-visible, textarea:focus-visible, select:focus-visible, button:focus-visible { outline: 2px solid var(--vscode-focusBorder); outline-offset: 1px }
  button.text { color: var(--link); background: transparent; border-color: transparent; padding-inline: 4px }
  button.row { display: grid; text-align: left; width: 100%; gap: 5px; margin: 2px 0; padding: 7px 10px;
    overflow-wrap: anywhere; background: transparent; border-color: transparent }
  button.row:hover { background: var(--vscode-list-hoverBackground) }
  button.row.selected { background: var(--vscode-list-activeSelectionBackground); color: var(--vscode-list-activeSelectionForeground);
    border-inline-start: 4px solid var(--vscode-focusBorder) }
  button.row.failure { border-bottom-color: var(--border) }
  button.row.failure .rowTitle::before { content: "⊗"; color: var(--red); margin-inline-end: 7px; font-size: 1.15em }
  button.row.failure .rowStatus[data-accent="true"] { color: var(--link) }
  button.row.selected .rowStatus[data-accent="true"] { color: inherit }
  .run-choice { display: flex; align-items: center }
  .rowTitle { font-weight: 600 }
  .muted { color: var(--muted) }
  .failed { color: var(--red) }
  #context, #failed-step { overflow-wrap: anywhere }
  label.field { display: grid; gap: 4px; margin-bottom: 10px; font-weight: 600 }
  label.field input, label.field textarea { font-weight: 400; width: 100% }
  .fields { display: grid; grid-template-columns: 1fr 1fr; gap: 12px }
  .review-nav { justify-content: space-between }
  .review-nav span { white-space: nowrap }
  #description { display: block; width: 100%; min-height: 15em; resize: vertical }
  .markdown-toolbar { display: flex; flex-wrap: wrap; gap: 4px; margin: -4px 0 8px }
  .markdown-toolbar button { min-width: 30px; padding-inline: 7px }
  .preview { overflow-wrap: anywhere; padding: 8px;
    border: 1px solid var(--border); border-radius: 4px }
  .preview p, .preview li { white-space: pre-wrap }
  .preview li p { margin: 0 }
  .preview pre { overflow-x: auto; background: var(--vscode-textCodeBlock-background); padding: 8px }
  details > summary { cursor: pointer }
  #screenshot, #video { width: 100%; max-height: 40vh; display: block; object-fit: contain; border: 1px solid var(--border); border-radius: 4px }
  #file-text { max-height: 40vh; overflow: auto; white-space: pre-wrap; overflow-wrap: anywhere }
  #evidence-list > div { display: flex; align-items: center; gap: 6px; box-shadow: 0 1px 0 var(--border); min-height: 30px }
  #evidence-list button { text-overflow: ellipsis; overflow: hidden; min-width: 0; text-align: left }
  #evidence-list span { margin-inline-start: auto; flex-shrink: 0; color: var(--muted) }
  #error { white-space: pre-wrap; overflow-wrap: anywhere; max-height: 12em; overflow: auto; color: var(--red) }
  hr { border: 0; border-top: 1px solid var(--border); margin: 16px 0 }
  dialog { color: var(--vscode-foreground); background: var(--vscode-editor-background); border: 1px solid var(--border); padding: 16px;
    width: min(580px, 90vw) }
  dialog::backdrop { background: #0007 }
  dialog textarea { min-height: 14em; width: 100% }
  #image-dialog { width: max-content; max-width: 92vw }
  #image-dialog img { display: block; object-fit: contain; max-width: 88vw; max-height: 76vh; margin-bottom: 12px }
  @media (max-width: 850px) { main { grid-template-columns: minmax(200px, 32%) 1fr } #evidence { grid-column: 2; border-top: 1px solid var(--border) } aside { grid-row: span 2 } }
  @media (max-width: 570px) { main { display: block } #evidence, aside { border-bottom: 1px solid var(--border) } header input { width: 100% } }
</style>
</head>
<body>
<header>
  <h1>Defects</h1>
  <nav id="defects-tabs" aria-label="Defects views" hidden>
    <button id="failed-tab" aria-pressed="true">Failed runs</button>
    <button id="tracked-tab" aria-pressed="false">Tracked defects</button>
  </nav>
  <input id="search" type="search" aria-label="Search runs or scenarios" placeholder="Search runs or scenarios">
  <select id="run-status" aria-label="Run status">
    <option value="failed">Failed runs</option><option value="all">All runs</option><option value="passed">Passed runs</option>
    <option value="partial">Incomplete runs</option><option value="cancelled">Cancelled runs</option>
  </select>
  <select id="date-range" aria-label="Date range">
    <option value="0">All dates</option><option value="1">Today</option><option value="7">Last 7 days</option><option value="30">Last 30 days</option>
  </select>
  <button id="connection" class="text">Connect Jira Cloud</button>
  <button id="disconnect" class="text" hidden>Disconnect Jira</button>
</header>
<p id="tracking-config" class="muted" hidden>Set a valid Defects suite ID and Jira project list in workspace settings to enable tracking.</p>
<main id="failed-view">
  <aside>
    <div class="bar"><h2>Run history</h2><button id="manage-runs" class="text" aria-pressed="false">Manage runs</button></div>
    <p id="history-full" class="muted" hidden>History is full. Clean up a saved run to record another.</p>
    <div id="runs" aria-label="Recorded runs"></div>
    <div class="bar" id="management-actions" hidden><button class="text" id="remove-selected" disabled>Clean up selected runs…</button></div>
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
  <section id="review" aria-label="Review bug">
    <div class="bar"><h2>Review bug</h2><button id="previous" aria-label="Previous failure">‹</button><span id="position"></span><button id="next" aria-label="Next failure">›</button></div>
    <p id="empty-review" class="muted">Select a failed run to review a bug.</p>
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
      <p id="check-jira" class="muted" hidden>Check Jira for the bug, then use Link existing to save its issue key.</p>
      <div class="bar"><span>Automated test failure</span><button id="template" class="text">Edit template</button></div>
      <label class="field">Summary<input id="summary" maxlength="${DEFECT_SUMMARY_LIMIT}"></label>
      <div class="bar"><label for="description">Description (Markdown)</label><button id="edit-view" aria-pressed="true">Edit</button><button id="preview-view" aria-pressed="false">Preview</button></div>
      ${markdownToolbar("Description formatting")}
      <textarea id="description" maxlength="${DEFECT_DESCRIPTION_LIMIT}" aria-describedby="description-example-hint"></textarea>
      <p id="description-example-hint" class="muted" hidden>Replace the Impact example with your own details. The unchanged example is omitted from the report.</p>
      <div id="description-preview" class="preview" aria-label="Description preview" hidden></div>
    </div>
  </section>
  <section id="evidence" aria-label="Evidence">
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
  <section aria-label="Tracked defect list">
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
  <aside id="tracked-details" aria-label="Tracked defect detail">
    <p id="tracked-empty" class="muted">Select a defect to review its Jira activity.</p>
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
<footer>
  <button id="copy" disabled>Copy</button><button id="export" disabled>Export…</button>
  <span id="status" role="status"></span>
  <button id="submit" class="primary" disabled>Create bug</button>
</footer>
<dialog id="template-dialog" aria-labelledby="template-heading">
  <h2 id="template-heading">Edit defect template</h2>
  <p>Use {{scenario}}, {{steps}}, {{expected}}, {{actual}}, {{context}}, {{project}}, or {{environment}}. A blank template restores the default.</p>
  ${markdownToolbar("Template formatting", "template")}
  <label class="field">Template (Markdown)<textarea id="template-text" maxlength="${DEFECT_TEXT_LIMIT}"></textarea></label>
  <details id="template-preview-toggle"><summary>Preview template</summary>
    <div id="template-preview" class="preview" aria-label="Template preview"></div>
  </details>
  <form method="dialog" class="bar"><button>Cancel</button><button id="save-template" type="button" class="primary">Save template</button></form>
</dialog>
<dialog id="image-dialog" aria-label="Screenshot preview">
  <img id="enlarged-screenshot" alt="">
  <form method="dialog"><button>Close preview</button></form>
</dialog>
<script nonce="${escapeHtml(nonce)}" src="${escapeHtml(script)}"></script>
</body></html>`;
}
