import { contentSecurityPolicy, escapeHtml } from "../utils/webview";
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
  return `<!doctype html><html lang="en"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="${escapeHtml(contentSecurityPolicy(nonce))}">
<title>Specwright Test Insights</title>
<style>
*{box-sizing:border-box}
:root{--ink:#142a3e;--muted:#52667b;--line:#dbe3ec;--teal:#096c60;--red:#c34635;--blue:#365bbb;--green:#197961}
body{margin:0;background:#f3f6f9;color:var(--ink);font:14px/1.45 -apple-system,BlinkMacSystemFont,"Segoe UI",Arial,sans-serif;font-variant-numeric:tabular-nums}
main,.wrap{max-width:1180px;margin:auto;padding:0 30px}
header{background:#122b3e;color:white}
header .wrap,nav,.row,.pages,.tools,#window,.legend,.tools label,#window label{display:flex;align-items:center;gap:10px;flex-wrap:wrap}
header .wrap,.row,.pager{justify-content:space-between}
header .wrap{padding-block:14px}
header nav{gap:14px}nav strong{font-size:18px;letter-spacing:-.5px;display:flex;align-items:center;gap:9px}header nav small{border-left:1px solid #476274;padding-left:14px;color:#c3d4e2}
button,input,select{font:inherit;font-weight:500;background:white;color:inherit;border:1px solid #cbd6e0;border-radius:7px;padding:7px 11px}
button,select{cursor:pointer}
button:focus-visible,input:focus-visible,select:focus-visible{outline:3px solid #609ae8;outline-offset:2px}
button:disabled{opacity:.45;cursor:default}
button:enabled:hover{background:#edf3f8}
header button{font-size:13px;font-weight:600;padding:8px 13px}
#pdf{background:transparent;border-color:#688090;margin-right:5px}
#csv{background:#def7ed;color:#12463c;border-color:transparent}
header button:enabled:hover{box-shadow:0 0 0 2px #8cabbf}
h1,h2,p{margin:0}h1{font-size:30px;line-height:1.2;letter-spacing:-1px}h2{font-size:17px;letter-spacing:-.4px}p,small,footer,.pager,.legend{color:var(--muted);font-size:13px}
.intro{padding-top:24px}.intro small{font-weight:600;color:#566d80;font-size:12px}
#window{gap:12px;margin-top:16px;font-size:13px}
#window label{gap:7px}#window small{margin-left:auto;font-size:12px}#scope{margin-top:10px}
#notice{display:flex;align-items:center;gap:14px;justify-content:space-between;flex-wrap:wrap}
#notice button{font-size:13px;color:var(--teal)}
#coverage{margin-top:6px;color:#805621}
.plot .missing{position:absolute;inset:0;display:grid;place-items:center;color:var(--muted)}
@media print{#resetPeriod{display:none}}
.card{background:white;border:1px solid var(--line);border-radius:13px;padding:18px 21px;margin-top:15px;box-shadow:0 2px 4px #1e334905;min-width:0}
.grid,.stats{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:16px}
.stats{grid-template-columns:repeat(4,minmax(0,1fr));gap:0}
.stats>div{padding:0 19px;border-left:1px solid var(--line)}
.stats>div:first-child{padding-left:0;border:0}
.stats>div:last-child{padding-right:0}
.stats small{font-size:12px}
.stats strong{display:block;font-size:26px;font-weight:650;letter-spacing:-.85px;line-height:1.25;margin:3px 0}
.stats>div:nth-child(2) strong{color:var(--green)}
.stats>div:nth-child(3) strong{color:var(--red)}
.stats small:first-child{font-weight:600;font-size:13px}
.card p{margin-top:3px}
.chip{padding:3px 8px;border-radius:5px;background:#edf3f8;color:#405d78;font-size:12px;font-weight:600}
.chart{--series:var(--red)}.chart:nth-child(2){--series:var(--blue)}
.plot{height:118px;margin:26px 5px 26px 38px;position:relative}
.plot svg{position:absolute;width:100%;height:100%;overflow:visible;pointer-events:none}
.rule{width:100%;position:absolute;border-top:1px dashed #dbe3ee}
.rule span{position:absolute;right:calc(100% + 9px);transform:translateY(-56%);font-size:11px;color:#546a80}
.plot button{position:absolute;top:0;bottom:0;width:var(--width);transform:translateX(-50%);padding:0;border:0;border-radius:0;background:transparent;font-size:11px;color:#4e6378}
.plot button:enabled:hover,.plot button[aria-pressed=true]{background:transparent;color:var(--series)}
.plot button b,.plot button small,.point{position:absolute;left:50%;transform:translateX(-50%);white-space:nowrap}
.plot button small{bottom:-24px;color:inherit;font-size:11px}
.plot button b{top:calc(var(--point) - 24px);font-size:11px;background:#ffffffdb;border-radius:4px;padding:0 3px}
.plot button[aria-pressed=true] small{font-weight:750}
.point{top:var(--point);height:10px;width:10px;border-radius:50%;border:2.5px solid var(--series);background:white;transform:translate(-50%,-50%)}
.plot button:is(:hover,[aria-pressed=true]) .point{background:var(--series);border:2px solid white;box-shadow:0 0 0 4px color-mix(in srgb,var(--series) 22%,transparent);width:13px;height:13px}
.legend{gap:11px;font-size:12px}
.pass{--color:#247c69}.fail{--color:#c24835}.retry{--color:#f3c769}.skip{--color:#d2dce7}
.legend span:before{content:"";display:inline-block;width:8px;height:8px;background:var(--color);margin-right:5px;border-radius:2px}
.scroll{overflow:auto}table{border-collapse:collapse;text-align:left;width:100%;font-size:13px;white-space:nowrap;margin-top:11px}
th,td{padding:9px 12px 9px 0;border-bottom:1px solid #e6ecf2}
th{font-weight:600;font-size:12px;color:var(--muted)}
td:first-child{font-weight:550}
td:last-child,th:last-child{text-align:right;padding-right:0}
tbody tr:last-child td{border:0}
.history{display:flex;gap:4px}
.history>*{background:var(--color);padding:0;width:18px;line-height:20px;text-align:center;border:0;border-radius:4px;color:white;font-size:11px;font-weight:600}
.history button[aria-pressed=true]{outline:1px solid #122b3e;outline-offset:1px}
.history button:enabled:hover{background:var(--color);filter:brightness(.9)}
.history .retry,.history .skip{color:#27384b}
.history button:focus-visible{outline:3px solid #3b81ca;outline-offset:1px}
#ranking button{border:0;background:transparent;padding:3px 0;color:var(--teal);font-weight:600}
#ranking button:hover{text-decoration:underline}
#ranking .rank{display:inline-block;width:26px;color:#6a7b90;font-weight:500}
.meter{display:inline-block;width:70px;height:6px;background:#f5e5e1;border-radius:4px;margin-right:9px;vertical-align:middle}
.meter i{display:block;background:#d15a46;border-radius:4px;height:100%}
#ranking tr:hover{background:#f8fafc}
#ranking .count{font-weight:650;color:#a63625}
#details{background:#f3f7fb;border-left:3px solid #6480b0;padding:10px 14px;margin-top:12px;font-size:13px}
.tools,.pager{margin-top:14px;font-size:13px}
.tools input{flex:1;min-width:170px}
.pager input{width:66px;text-align:center;padding-inline:3px}
.pages label{white-space:nowrap}
#empty{padding:32px 0;text-align:center}
#report{scroll-margin-top:10px}
footer{padding:16px 0 28px;font-size:12px}
#printCases,.printOnly,[hidden]{display:none!important}
@media screen{
 .scroll{max-height:28rem;overflow:auto;isolation:isolate}
 th{position:sticky;top:0;z-index:1;background:white}
 th:first-child,td:first-child{position:sticky;left:0;z-index:2;width:clamp(9rem,34vw,24rem);min-width:9rem;max-width:50vw;background:white;white-space:normal;overflow-wrap:anywhere;box-shadow:1px 0 var(--line)}
 th:first-child{z-index:3}
 .scroll :focus-visible{position:relative;z-index:4}
 #ranking .case-context{max-width:100%;white-space:nowrap}
 #ranking tr:hover td:first-child{background:#f8fafc}
}
@media(max-width:930px){.stats strong{font-size:21px}.stats>div{padding-inline:12px}#window small{margin-left:0}}
@media(max-width:800px){main,.wrap{padding-inline:14px}.card{padding:15px}.grid{display:block}.stats{grid-template-columns:1fr 1fr;row-gap:18px}.stats>div:nth-child(odd){border:0;padding-left:0}.intro small{display:none}.stats strong{font-size:21px}}
@media(max-width:570px){.pages{gap:4px}.pages button{padding:7px 5px}.pages input{width:49px}.tools input{min-width:100%}.stats strong{font-size:19px}.stats small{font-size:11px}.stats>div{padding-inline:6px}.plot button b{font-size:10px}.plot button:not([aria-pressed=true]):nth-of-type(even) b{display:none}h1{font-size:25px}#window{gap:7px}#window{display:grid;grid-template-columns:repeat(2,minmax(0,1fr))}#window label:first-child,#window small{grid-column:1/-1}#window label:first-child{justify-content:space-between}#window label:has(input){display:grid;min-width:0}#window input{min-width:0}#window input{width:100%;padding:6px}.legend{font-size:11px;gap:7px}}
@page{size:A4 portrait;margin:9mm}
@media print{
 body{zoom:.76;background:white;print-color-adjust:exact;-webkit-print-color-adjust:exact}
 .wrap,main{padding:0}
 header .wrap{padding:10px 16px}
 #window,.tools,.pager,#cases,#empty,.screenOnly,header div.actions,.intro small{display:none!important}
 .grid{display:grid}.stats{grid-template-columns:repeat(4,1fr)}.stats>div{padding:0 14px}.stats>div:nth-child(3){padding-left:14px;border-left:1px solid var(--line)}
 .printOnly{display:inline!important}#printCases{display:table-row-group!important}
 .intro{padding-top:14px}h1{font-size:23px}h2{font-size:16px}.stats strong{font-size:22px}
 .scroll{overflow:visible}table{white-space:normal}.card{padding:12px 16px;margin-top:12px;box-shadow:none}
 .plot{height:105px}.legend,.chip{font-size:11px}.history>*{width:15px;line-height:17px}
 td,th{padding:6px 6px 6px 0;font-size:12px}
 #ranking button{color:var(--ink)}.meter{width:48px}
 footer{padding:12px 0 0}
}

.chart-scroll{overflow-x:auto;padding-top:1px;padding-bottom:3px}
.chart-scroll .plot{min-width:calc(var(--runs, 0) * 36px)}
.plot button:not([aria-pressed=true]):nth-of-type(even) small{font-size:10px}
.history .skip,.history .retry{color:#27384b}
.history .missing-result{--color:#edf2f7;color:#52667b}
#storage-notice{padding-top:12px;color:#805621}
#run-picker{margin-top:12px;display:flex;gap:8px;align-items:center}
#run-picker select{max-width:80%}
.case-context{display:block;overflow:hidden;text-overflow:ellipsis;max-width:32ch}
#html,#cleanup,#import{background:#244258;border-color:#688090;margin-right:5px}
.actions{display:flex;gap:5px;flex-wrap:wrap}
.import-actions{display:flex;gap:5px;align-items:center}
#import-help{border-color:#8cabbf;background:transparent;color:white;padding:7px 10px;font-size:13px;line-height:1}
#import-help:enabled:hover{background:#244258}
.import-requirements{position:fixed;z-index:8;width:min(31rem,calc(100vw - 28px));max-height:calc(100vh - 28px);overflow:auto;background:white;color:var(--ink);border:1px solid #b8c9d8;border-radius:10px;padding:16px;box-shadow:0 12px 30px #06121c55;font-size:13px}
.import-requirements h2{margin:0 0 7px}.import-requirements p{margin:8px 0}.import-requirements p code{background:#244258;border-radius:3px;color:#f4f8fc;padding:1px 3px}.import-command{display:flex;align-items:center;gap:8px;margin-top:10px}.import-command code{display:block;flex:1 1 0;min-width:0;white-space:normal;overflow-wrap:anywhere;word-break:break-word;background:#edf3f8;border-radius:5px;padding:8px;color:#17344b;font-family:ui-monospace,SFMono-Regular,Menlo,monospace}.import-command button{white-space:nowrap}.import-sample{margin-top:8px;border:0;padding:0;background:transparent;color:var(--teal);text-decoration:underline}.import-requirements pre{margin:8px 0 0;padding:10px;overflow:auto;background:#244258;border-radius:6px;font:12px/1.4 ui-monospace,SFMono-Regular,Menlo,monospace;color:#f4f8fc}.copy-feedback{margin-top:7px!important;font-size:12px}.copy-feedback:empty{display:none}
@media(max-width:1080px){.import-help-label{display:none}}@media(max-width:570px){.import-command{align-items:stretch;flex-direction:column}}
@media print { #run-picker{display:none!important}.chart-scroll{overflow:visible}.chart-scroll .plot{min-width:0} }
</style>
</head><body>
<header><div class="wrap"><nav><strong><svg width="26" height="26" viewBox="0 0 28 28" aria-hidden="true"><rect width="28" height="28" rx="7" fill="#7ee0c6"/><path d="M6 14l5 5L22 8" stroke="#122b3e" fill="none" stroke-width="3.2" stroke-linecap="round" stroke-linejoin="round"/></svg>Specwright</strong><small>Test insights</small></nav><div class="actions">${importActions}<button id="cleanup" ${offline ? "hidden" : ""}>Clean up history…</button><button id="html" ${offline ? "hidden" : ""} disabled>Save HTML…</button><button id="pdf" disabled>Print / PDF</button><button id="csv" disabled>Download CSV</button></div></div></header>
<div class="wrap">
<div class="row intro"><h1>Test Insights</h1>${offline ? '<span class="chip">Saved report</span>' : ""}</div>
<p id="storage-notice" role="status" hidden></p>
<div id="window" role="group" aria-label="Report period">
<label>Report period <select id="period">
<option value="1">Latest day</option><option value="3">Last 3 days</option><option value="7" selected>Last 7 days</option><option value="custom">Custom dates</option>
</select></label>
<label>From <input type="date" id="from" required></label>
<label>Through <input type="date" id="through" required></label>
<small id="limits"></small>
</div>
<div id="notice" class="card"><p id="message" role="status">Loading workspace history…</p><button id="resetPeriod" hidden>Show latest 7 days</button></div>
</div><main id="content" hidden>
<p id="scope" role="status"></p><p id="coverage" hidden></p>
<section id="summary" class="stats card" aria-live="polite"></section>
<div class="grid">
<section class="card chart"><div class="row"><h2>Failure rate</h2><span class="chip" id="failureChange"></span></div>
<p>Final failures as a share of recorded executed tests</p>
<div class="chart-scroll"><div class="plot" id="outcomes" role="group" aria-label="Failure rate by run"></div></div></section>
<section class="card chart"><div class="row"><h2>Elapsed time</h2><span class="chip" id="timeChange"></span></div>
<p>Wall time per run in minutes</p>
<div class="chart-scroll"><div class="plot" id="times" role="group" aria-label="Elapsed minutes by run"></div></div></section>
</div>
<section class="card" id="leaders">
<div class="row"><h2>Most frequent failures</h2><div class="legend"><span class="pass">Passed</span><span class="retry">Passed on retry</span><span class="fail">Failed</span><span class="skip">Skipped</span></div></div>
<p id="frequent"></p>
<div class="scroll"><table><thead><tr><th>Test case</th><th>Failures</th><th>Failure rate</th><th>History, oldest first</th><th>Last failed</th><th>Linked bug</th></tr></thead><tbody id="ranking"></tbody></table></div>
</section>
<section class="card" id="report"><div class="row"><h2 id="heading"></h2><small><span class="screenOnly">Slowest first</span><span class="printOnly">8 slowest cases across the full run</span> &nbsp; · &nbsp; History runs from oldest to newest</small></div>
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
<div class="scroll"><table><thead><tr><th>Scenario / example</th><th>Context</th><th>Result</th><th>Duration</th><th>History</th><th>Recent pattern</th><th>Linked bug</th></tr></thead><tbody id="cases"></tbody><tbody id="printCases"></tbody></table></div>
<p id="empty" hidden>No matching cases. Try another search or result.</p>
<nav class="pager" aria-label="Case pages below table"></nav></section>
<footer>Each history cell represents one run. A dash means the case has no recorded result. Reported test durations include retries when available. The CSV contains <span id="csvTotal"></span> in this period.</footer></main>
${loader}
</body></html>`;
}
