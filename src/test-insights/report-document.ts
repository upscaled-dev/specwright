import { contentSecurityPolicy, escapeHtml } from "../utils/webview";
import { renderWorkspaceHeader, workspaceWebviewStyles } from "../ui/workspace-webview";
import { EXECUTION_LIMITS } from "../core/execution-limits";
import { INSIGHTS_RESULT_LIMIT, PLAYWRIGHT_IMPORT_COMMAND, type InsightSnapshot } from "../webview/test-insights-protocol";

type ReportScript =
  | { readonly uri: string }
  | (InsightSnapshot & { readonly bundle: string });

export function renderTestInsightsDocument(nonce: string, script: ReportScript): string {
  const offline = "bundle" in script;
  const runs = offline ? script.runs.map(({ importFingerprint: _importFingerprint, ...run }) => run) : [];
  const payload = offline ? Buffer.from(JSON.stringify({ period: script.period, runs, notice: script.notice, selected: script.selected })).toString("base64") : "";
  const loader = offline
    ? `<template id="offline-report">${payload}</template><script nonce="${escapeHtml(nonce)}">${script.bundle.replace(/<\/script/gi, "<\\/script")}</script>`
    : `<script nonce="${escapeHtml(nonce)}" src="${escapeHtml(script.uri)}"></script>`;
  const importSample = escapeHtml(JSON.stringify({
    config: { rootDir: "", projects: [] }, errors: [],
    stats: { startTime: new Date().toISOString(), duration: 12, expected: 1, unexpected: 0, flaky: 0, skipped: 0 },
    suites: [{ title: "checkout.spec.ts", specs: [{ title: "Checkout", file: "checkout.spec.ts", line: 1,
      tests: [{ expectedStatus: "passed", results: [{ status: "passed", duration: 12 }] }] }]}],
  }, null, 2));
  const importActions = offline
    ? `<button id="import" hidden>Import Playwright Report…</button>`
    : `<div class="import-actions">
  <button id="import">Import Playwright Report…</button>
  <button id="import-help" aria-label="Import requirements" aria-expanded="false" aria-controls="import-requirements">ⓘ<span class="import-help-label"> Import requirements</span></button>
  <section id="import-requirements" class="import-requirements" role="dialog" aria-labelledby="import-requirements-title" tabindex="-1" hidden>
    <h2 id="import-requirements-title">Import requirements</h2>
    <p>Choose a UTF-8 <code>.json</code> file from Playwright’s JSON reporter. Each file can be up to ${EXECUTION_LIMITS.reportBytesPerRun / (1024 * 1024)} MiB with up to ${INSIGHTS_RESULT_LIMIT.toLocaleString()} results. Duplicate reports are skipped. HTML, JUnit XML, and ZIP files are unsupported.</p>
    <p>Run this in a UTF-8 shell in your Playwright project. It replaces <code>report.json</code>.</p>
    <div class="import-command"><code id="import-command">${escapeHtml(PLAYWRIGHT_IMPORT_COMMAND)}</code><button id="copy-import-command">Copy command</button></div>
    <p id="copy-import-feedback" class="copy-feedback" role="status" aria-live="polite"></p>
    <button id="import-sample" class="import-sample" aria-expanded="false" aria-controls="import-sample-json">View sample JSON</button>
    <pre id="import-sample-json" hidden>${importSample}</pre>
  </section>
</div>`;
  const scanActions = offline ? "" : '<button id="report-locations">Report locations</button><button id="scan-reports" disabled>Scan reports</button>';
  const actions = `${scanActions}${importActions}<button class="workspace-action workspace-action--quiet" id="cleanup" ${offline ? "hidden" : ""}>Clean up history…</button><button class="workspace-action workspace-action--quiet" id="html" ${offline ? "hidden" : ""} disabled>Save HTML…</button><button class="workspace-action workspace-action--quiet" id="pdf" disabled>Print / PDF</button><button class="workspace-action workspace-action--primary" id="csv" disabled>Download CSV</button>`;
  return `<!doctype html><html lang="en"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="${escapeHtml(contentSecurityPolicy(nonce))}">
<title>Specwright Test Insights</title>
<style>${workspaceWebviewStyles}
.row,.pages,.tools,#window,.legend,.tools label,#window label,.pager{display:flex;align-items:center;gap:10px;flex-wrap:wrap}.row,.pager{justify-content:space-between}
h1,h2,p{margin:0}h1{font-size:30px;line-height:1.2;letter-spacing:-1px}h2{font-size:17px;letter-spacing:-.4px}p,small,footer,.pager,.legend{color:var(--muted);font-size:13px}
.intro{padding-top:24px}.intro small{font-weight:600;color:#566d80;font-size:12px}
#window{gap:12px;margin-top:16px;font-size:13px}
#window label{gap:7px}#window small{margin-left:auto;font-size:12px}#scope{margin-top:10px}
#single-run-picker,#single-run{min-width:0;max-width:100%}
#notice{display:flex;align-items:center;gap:14px;justify-content:space-between;flex-wrap:wrap}
#notice button{font-size:13px;color:var(--vscode-textLink-foreground,var(--teal))}
#coverage{margin-top:6px;color:var(--warning-text)}
.plot .missing{position:absolute;inset:0;display:grid;place-items:center;color:var(--muted)}
@media print{#resetPeriod{display:none}}
.grid,.stats{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:16px}
.stats{grid-template-columns:repeat(4,minmax(0,1fr));gap:0}
.stats>div{padding:0 19px;border-left:1px solid var(--line)}
.stats>div:first-child{padding-left:0;border:0}
.stats>div:last-child{padding-right:0}
.stats small{font-size:12px}
.stats small,#details{overflow-wrap:anywhere}
.stats strong{display:block;font-size:26px;font-weight:650;letter-spacing:-.85px;line-height:1.25;margin:3px 0}
.stats>div:first-child strong{font-size:18px;overflow-wrap:anywhere}
.stats>div:nth-child(2) strong{color:var(--positive-text)}
.stats>div:nth-child(3) strong{color:var(--failure-text)}
.stats small:first-child{font-weight:600;font-size:13px}
.workspace-panel p{margin-top:3px}
.chip{padding:3px 7px;border-radius:4px;background:var(--vscode-badge-background,#edf3f8);color:var(--vscode-badge-foreground,#405d78);font-size:11px;font-weight:600}
.chart{--series:var(--red)}.chart:nth-child(2){--series:var(--blue)}
.plot{--axis-label-gap:9px;height:118px;margin:26px 5px 26px max(38px,calc(var(--axis-label-width,0px) + var(--axis-label-gap) + 2px));position:relative}
.plot svg{position:absolute;width:100%;height:100%;overflow:visible;pointer-events:none}
.rule{width:100%;position:absolute;border-top:1px dashed var(--line)}
.rule span{position:absolute;right:calc(100% + var(--axis-label-gap));transform:translateY(-56%);font-size:11px;color:var(--muted);white-space:nowrap}
.plot button{position:absolute;top:0;bottom:0;width:var(--width);transform:translateX(-50%);padding:0;border:0;border-radius:0;background:transparent;font-size:11px;color:var(--muted)}
.plot button:enabled:hover,.plot button[aria-pressed=true]{background:transparent;color:color-mix(in srgb,var(--series) 75%,var(--ink))}
.plot button b,.plot button small,.point,.missing-value{position:absolute;left:50%;transform:translateX(-50%);white-space:nowrap}
.missing-value{top:50%;transform:translate(-50%,-50%)}
.plot button small{bottom:-24px;color:inherit;font-size:11px}
.plot button b{top:calc(var(--point) - 24px);font-size:11px;background:var(--panel);color:var(--ink);border-radius:4px;padding:0 3px}
.plot button[aria-pressed=true] small{font-weight:750}
.point{top:var(--point);height:10px;width:10px;border-radius:50%;border:2.5px solid var(--series);background:var(--panel);transform:translate(-50%,-50%)}
.plot button:is(:hover,[aria-pressed=true]) .point{background:var(--series);border:2px solid white;box-shadow:0 0 0 4px color-mix(in srgb,var(--series) 22%,transparent);width:13px;height:13px}
.legend{gap:11px;font-size:12px}
.pass{--color:#247c69}.fail{--color:#c24835}.retry{--color:#f3c769}.skip{--color:#d2dce7}
.legend span:before{content:"";display:inline-block;width:8px;height:8px;background:var(--color);margin-right:5px;border-radius:2px}
.scroll{overflow:auto}
.history{display:flex;gap:4px}
.history>*{background:var(--color);padding:0;width:18px;line-height:20px;text-align:center;border:0;border-radius:4px;color:white;font-size:11px;font-weight:600}
.history button[aria-pressed=true]{outline:1px solid var(--focus);outline-offset:1px}
.history button:enabled:hover{background:var(--color);filter:brightness(.9)}
.history .retry,.history .skip{color:#27384b}
.history button:focus-visible{outline:3px solid var(--focus);outline-offset:1px}
#ranking button{border:0;background:transparent;padding:3px 0;color:var(--vscode-textLink-foreground,var(--teal));font-weight:600}
#ranking button:hover{text-decoration:underline}
#ranking .rank{display:inline-block;width:26px;color:var(--muted);font-weight:500}
.meter{display:inline-block;width:70px;height:6px;background:color-mix(in srgb,var(--red) 18%,var(--panel));border-radius:4px;margin-right:9px;vertical-align:middle}
.meter i{display:block;background:var(--red);border-radius:4px;height:100%}
#ranking tr:hover{background:var(--vscode-list-hoverBackground,#f8fafc)}
#ranking .count{font-weight:650;color:var(--failure-text)}
#details{background:var(--vscode-textBlockQuote-background,var(--surface));border-left:3px solid var(--vscode-textBlockQuote-border,var(--line));padding:9px 12px;margin-top:12px;font-size:13px}
.tools,.pager{margin-top:14px;font-size:13px}
.tools input{flex:1;min-width:170px}
.pager input{width:66px;text-align:center;padding-inline:3px}
.pages label{white-space:nowrap}
#empty{padding:32px 0;text-align:center}
#section-navigation{display:flex;gap:5px;flex-wrap:wrap;margin-top:12px}#section-navigation a{color:var(--vscode-textLink-foreground,var(--blue));font-size:12px;text-decoration:none;padding:3px 5px;border-radius:3px}#section-navigation a:hover{text-decoration:underline;background:var(--vscode-toolbar-hoverBackground,#edf3f8)}
#report{scroll-margin-top:10px}
footer{padding:16px 0 28px;font-size:12px}
#printCases,#print-chart-note,.printOnly,[hidden]{display:none!important}
@media screen{
 .scroll{max-height:28rem;overflow:auto;isolation:isolate}
 th{position:sticky;top:0;z-index:1;background:var(--panel)}
 th:first-child,td:first-child{position:sticky;left:0;z-index:2;width:clamp(9rem,34vw,24rem);min-width:9rem;max-width:50vw;background:var(--panel);white-space:normal;overflow-wrap:anywhere;box-shadow:1px 0 var(--line)}
 th:first-child{z-index:3}
 .scroll :focus-visible{position:relative;z-index:4}
 #ranking .case-context{max-width:100%;white-space:nowrap}
 #ranking tr:hover td:first-child{background:var(--vscode-list-hoverBackground,#f8fafc)}
}
@media(max-width:930px){.stats strong{font-size:21px}.stats>div{padding-inline:12px}#window small{margin-left:0}}
@media(max-width:800px){.workspace-panel{padding:14px}.grid{display:block}.stats{grid-template-columns:1fr 1fr;row-gap:18px}.stats>div:nth-child(odd){border:0;padding-left:0}.intro small{display:none}.stats strong{font-size:21px}}
@media(max-width:570px){.pages{gap:4px}.pages button{padding:7px 5px}.pages input{width:49px}.tools input{min-width:100%}.stats strong{font-size:19px}.stats small{font-size:11px}.stats>div{padding-inline:6px}h1{font-size:25px}#window{gap:7px}#window{display:grid;grid-template-columns:repeat(2,minmax(0,1fr))}#window label:first-child,#single-run-picker,#window small{grid-column:1/-1}#window label:first-child{justify-content:space-between}#window label:has(input){display:grid;min-width:0}#window input{min-width:0}#window input{width:100%;padding:6px}.legend{font-size:11px;gap:7px}}
@page{size:A4 portrait;margin:9mm}
@media print{
 body{zoom:.76;background:white;print-color-adjust:exact;-webkit-print-color-adjust:exact}
 .workspace-wrap{padding:0}
 .workspace-header .workspace-wrap{padding:10px 16px}
 #window,.tools,.pager,#cases,#empty,.screenOnly,.intro small{display:none!important}
 .grid{display:grid}.stats{grid-template-columns:repeat(4,1fr)}.stats>div{padding:0 14px}.stats>div:nth-child(3){padding-left:14px;border-left:1px solid var(--line)}
 .printOnly{display:inline!important}#printCases{display:table-row-group!important}
 .intro{padding-top:14px}h1{font-size:23px}h2{font-size:16px}.stats strong{font-size:22px}
 .scroll{overflow:visible}.workspace-table{white-space:normal}.workspace-panel{padding:12px 16px;margin-top:12px}
 .plot{height:105px}.legend,.chip{font-size:11px}.history>*{width:15px;line-height:17px}
 .plot button :is(b,.missing-value){top:-26px;transform:translateX(-50%)}
 .plot button:not(.print-label) :is(b,small,.missing-value){display:none}
 #trends:has(.plot button:not(.print-label)) + #print-chart-note{display:block!important;margin-top:6px}
 td,th{padding:6px 6px 6px 0;font-size:12px}
 td{overflow-wrap:anywhere}
 #ranking button{color:var(--ink)}.meter{width:48px}
 footer{padding:12px 0 0}
}

.chart-scroll{overflow-x:auto;padding-top:1px;padding-bottom:3px}
.chart-scroll .plot{min-width:var(--plot-min-width,0px)}
.history .missing-result{--color:var(--vscode-list-inactiveSelectionBackground,var(--surface));color:var(--ink)}
#storage-notice{padding-top:12px;color:var(--warning-text)}
#run-picker{margin-top:12px;display:flex;gap:8px;align-items:center}
#run-picker select{max-width:80%}
.case-context{display:block;overflow:hidden;text-overflow:ellipsis;max-width:32ch}
.case-source{display:block;overflow-wrap:anywhere}
#html,#cleanup,#import{background:var(--vscode-button-secondaryBackground,#244258);color:var(--vscode-button-secondaryForeground,#fff);border-color:var(--vscode-button-border,transparent);margin-right:5px}
.import-actions{display:flex;gap:5px;align-items:center}
#import-help{border-color:currentColor;background:transparent;color:inherit;padding:7px 10px;font-size:13px;line-height:1}
#import-help:enabled:hover{background:var(--vscode-toolbar-hoverBackground,#244258)}
.import-requirements{position:fixed;z-index:8;width:min(31rem,calc(100vw - 28px));max-height:calc(100vh - 28px);overflow:auto;background:var(--panel);color:var(--ink);border:1px solid var(--line);border-radius:7px;padding:16px;box-shadow:0 12px 30px color-mix(in srgb,var(--ink) 32%,transparent);font-size:13px}
.import-requirements h2{margin:0 0 7px}.import-requirements p{margin:8px 0}.import-requirements p code{background:var(--vscode-textCodeBlock-background,var(--surface));border-radius:3px;color:var(--ink);padding:1px 3px}.import-command{display:flex;align-items:center;gap:8px;margin-top:10px}.import-command code{display:block;flex:1 1 0;min-width:0;white-space:normal;overflow-wrap:anywhere;word-break:break-word;background:var(--vscode-textCodeBlock-background,var(--surface));border-radius:5px;padding:8px;color:var(--ink);font-family:var(--vscode-editor-font-family,ui-monospace,SFMono-Regular,Menlo,monospace)}.import-command button{white-space:nowrap}.import-sample{margin-top:8px;border:0;padding:0;background:transparent;color:var(--vscode-textLink-foreground,var(--teal));text-decoration:underline}.import-requirements pre{margin:8px 0 0;padding:10px;overflow:auto;background:var(--vscode-textCodeBlock-background,var(--surface));border-radius:6px;font:12px/1.4 var(--vscode-editor-font-family,ui-monospace,SFMono-Regular,Menlo,monospace);color:var(--ink)}.copy-feedback{margin-top:7px!important;font-size:12px}.copy-feedback:empty{display:none}
@media(max-width:1200px){.import-help-label{display:none}}@media(max-width:570px){.import-command{align-items:stretch;flex-direction:column}}
@media print { #run-picker{display:none!important}.chart-scroll{overflow:visible}.chart-scroll .plot{min-width:0} }
@media(forced-colors:active){.chip,#coverage,.stats>div strong,.rule span,.plot button{color:CanvasText!important;background:Canvas!important}}
</style>
</head><body>
${renderWorkspaceHeader("Specwright", "Quality / Test Insights", actions)}
<div class="workspace-wrap">
<div class="row intro"><h1>Test Insights</h1>${offline ? '<span class="chip">Saved report</span>' : ""}</div>
<p id="storage-notice" class="workspace-status" role="status" hidden></p>
${offline ? "" : '<p id="scan-notice" class="workspace-status" role="status" hidden></p>'}
<div id="window" role="group" aria-label="Report period">
<label>Report period <select id="period">
<option value="1">Latest day</option><option value="3">Last 3 days</option><option value="7" selected>Last 7 days</option><option value="custom">Custom dates</option>
</select></label>
<label>From <input type="date" id="from" required></label>
<label>Through <input type="date" id="through" required></label>
<label id="single-run-picker" hidden>View one run <select id="single-run"></select></label>
<small id="limits"></small>
</div>
<div id="notice" class="workspace-panel workspace-empty"><p id="message" role="status">Loading workspace history…</p><button class="workspace-action" id="resetPeriod" hidden>Show latest 7 days</button></div>
</div><main id="content" class="workspace-wrap" hidden>
<p id="scope" class="workspace-status" role="status"></p><p id="coverage" class="workspace-status" hidden></p>
<nav id="section-navigation" class="workspace-section-navigation" aria-label="Insights sections"><a href="#summary">Summary and trends</a><a href="#leaders">Frequent failures</a><a href="#report">Selected run</a></nav>
<section id="summary" class="stats workspace-panel" aria-live="polite" tabindex="-1"></section>
<div class="grid" id="trends">
<section class="workspace-panel chart"><div class="row"><h2>Failure rate</h2><span class="chip" id="failureChange"></span></div>
<p>Final failures as a share of recorded executed tests</p>
<div class="chart-scroll"><div class="plot" id="outcomes" role="group" aria-label="Failure rate by run"></div></div></section>
<section class="workspace-panel chart"><div class="row"><h2>Elapsed time</h2><span class="chip" id="timeChange"></span></div>
<p>Wall time per run in minutes</p>
<div class="chart-scroll"><div class="plot" id="times" role="group" aria-label="Elapsed minutes by run"></div></div></section>
</div>
<p id="print-chart-note">All recorded points are shown. Some run labels are omitted to fit the page.</p>
<section class="workspace-panel" id="leaders" tabindex="-1">
<div class="row"><h2>Most frequent failures</h2><div class="legend"><span class="pass">Passed</span><span class="retry">Passed on retry</span><span class="fail">Failed</span><span class="skip">Skipped</span></div></div>
<p id="frequent"></p>
<div class="scroll"><table class="workspace-table"><thead><tr><th>Test case</th><th>Failures</th><th>Failure rate</th><th>History, oldest first</th><th>Last failed</th><th>Linked bug</th></tr></thead><tbody id="ranking"></tbody></table></div>
</section>
<section class="workspace-panel" id="report" tabindex="-1"><div class="row"><h2 id="heading"></h2><small><span class="screenOnly">Slowest first</span><span class="printOnly">8 slowest cases across the full run</span> &nbsp; · &nbsp; History runs from oldest to newest</small></div>
<label id="run-picker">Selected run <select id="run-selection"></select></label>
<div id="details" role="status"></div>
<div class="tools">
<input type="search" id="query" placeholder="Search cases, contexts or linked bugs" aria-label="Search cases, contexts or linked bugs">
<select id="result" aria-label="Result"><option value="">All results</option><option value="F">Failed</option><option value="T">Timed out</option><option value="I">Interrupted</option><option value="U">Unavailable</option><option value="R">Passed on retry</option><option value="P">Passed first try</option><option value="S">Skipped</option></select>
<label>Rows per page <select id="size"><option>10</option><option selected>25</option><option>50</option><option>100</option></select></label>
</div>
<template id="pagination">
<span class="range" role="status"></span>
<div class="pages">
<button data-move="first">First</button><button data-move="prev">Previous</button>
<label>Page <input type="number" min="1" aria-label="Go to page"> of <span></span></label>
<button data-move="next">Next</button><button data-move="last">Last</button>
</div>
</template>
<nav class="pager" aria-label="Case pages above table"></nav>
<div class="scroll"><table class="workspace-table"><thead><tr><th>Scenario / example</th><th>Context</th><th>Result</th><th>Duration</th><th>History</th><th>Recent pattern</th><th>Linked bug</th></tr></thead><tbody id="cases"></tbody><tbody id="printCases"></tbody></table></div>
<p id="empty" hidden>No matching cases. Try another search or result.</p>
<nav class="pager" aria-label="Case pages below table"></nav></section>
<footer>Each history cell represents one run. A dash means the case has no recorded result. Reported test durations include retries when available. The CSV contains <span id="csvTotal"></span> in this period.</footer></main>
${loader}
</body></html>`;
}
