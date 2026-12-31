import { escapeHtml } from "../utils/webview";

export const workspaceLayoutStyles = `
:root{--workspace-gutter:16px}
@media(max-width:600px){:root{--workspace-gutter:12px}}
.workspace-wrap{padding-inline:var(--workspace-gutter)}
`;

export const workspaceWebviewStyles = `${workspaceLayoutStyles}
*{box-sizing:border-box}

:root{
  --ink:var(--vscode-foreground,#142a3e);
  --muted:var(--vscode-descriptionForeground,#52667b);
  --surface:var(--vscode-editor-background,#f3f6f9);
  --panel:var(--vscode-sideBar-background,#fff);
  --line:var(--vscode-widget-border,#dbe3ec);
  --control:var(--vscode-input-background,#fff);
  --control-border:var(--vscode-input-border,#cbd6e0);
  --focus:var(--vscode-focusBorder,#609ae8);
  --teal:var(--vscode-charts-green,#096c60);
  --red:var(--vscode-testing-iconFailed,#c34635);
  --blue:var(--vscode-charts-blue,#365bbb);
  --green:var(--vscode-testing-iconPassed,#197961);
  --warning:var(--vscode-editorWarning-foreground,#805621);
  --positive-text:color-mix(in srgb,var(--green) 45%,var(--ink));
  --failure-text:color-mix(in srgb,var(--red) 78%,var(--ink));
  --warning-text:color-mix(in srgb,var(--warning) 68%,var(--ink));
}

body{
  margin:0;
  padding:0;
  background:var(--surface);
  color:var(--ink);
  font-family:var(--vscode-font-family,-apple-system,BlinkMacSystemFont,"Segoe UI",Arial,sans-serif);
  font-size:var(--vscode-font-size,14px);
  line-height:1.45;
  font-variant-numeric:tabular-nums;
}

.workspace-header{
  background:var(--vscode-titleBar-activeBackground,#122b3e);
  color:var(--vscode-titleBar-activeForeground,#fff);
  border-bottom:1px solid var(--line);
}
.workspace-header .workspace-wrap,.workspace-breadcrumb{
  display:flex;
  align-items:center;
  gap:10px;
  flex-wrap:wrap;
}
.workspace-header .workspace-wrap{justify-content:space-between;padding-block:10px}
.workspace-breadcrumb{gap:9px}
.workspace-breadcrumb strong{display:flex;align-items:center;gap:8px;font-size:14px;letter-spacing:-.2px}
.workspace-breadcrumb small{
  padding-left:9px;
  color:inherit;
  border-left:1px solid color-mix(in srgb,currentColor 30%,transparent);
  opacity:.78;
}

button,input,select,textarea{
  padding:6px 9px;
  color:var(--vscode-input-foreground,var(--ink));
  background:var(--control);
  border:1px solid var(--control-border);
  border-radius:4px;
  font:inherit;
  font-weight:500;
}
input[type=date]{color-scheme:light}
.vscode-dark:not(.vscode-high-contrast-light) input[type=date],
.vscode-high-contrast:not(.vscode-high-contrast-light) input[type=date]{color-scheme:dark}
button,select{cursor:pointer}
button:focus-visible,input:focus-visible,select:focus-visible,textarea:focus-visible,a:focus-visible{outline:2px solid var(--focus);outline-offset:2px}
button:disabled{opacity:.45;cursor:default}
button:enabled:hover{background:var(--vscode-toolbar-hoverBackground,#edf3f8)}

.workspace-actions{display:flex;gap:4px;flex-wrap:wrap}
.workspace-action{padding:6px 9px;font-size:12px;font-weight:600;white-space:nowrap}
.workspace-action--quiet{background:transparent}
.workspace-action--primary{
  color:var(--vscode-button-foreground,#12463c);
  background:var(--vscode-button-background,#def7ed);
  border-color:transparent;
}
.workspace-action--primary:enabled:hover{background:var(--vscode-button-hoverBackground,#c8ecdf)}

.workspace-panel{
  min-width:0;
  padding:16px;
  margin-top:14px;
  background:var(--panel);
  border:1px solid var(--line);
  border-radius:7px;
}
.workspace-status{font-size:12px;color:var(--muted)}
.workspace-empty{min-height:7rem;align-content:center;text-align:center}

.workspace-table{
  width:100%;
  margin-top:11px;
  border-collapse:collapse;
  text-align:left;
  white-space:nowrap;
  font-size:13px;
}
.workspace-table th,.workspace-table td{padding:9px 12px 9px 0;border-bottom:1px solid var(--line)}
.workspace-table th{color:var(--muted);font-size:12px;font-weight:600}
.workspace-table td:first-child{font-weight:550}
.workspace-table td:last-child,.workspace-table th:last-child{text-align:right;padding-right:0}
.workspace-table tbody tr:last-child td{border:0}

@media print{
  :root{
    --surface:#fff;
    --panel:#fff;
    --ink:#111;
    --muted:#333;
    --line:#777;
    --control:#fff;
    --control-border:#777;
    --focus:#111;
    --teal:#075d52;
    --red:#9d281d;
    --blue:#264a9a;
    --green:#146048;
    --warning:#685000;
  }
  .workspace-section-navigation,.workspace-header .workspace-actions{display:none!important}
  .workspace-panel{box-shadow:none}
  .workspace-table{white-space:normal}
}

@media(forced-colors:active){
  .workspace-status,.workspace-panel,.workspace-table th,.workspace-table td,button,input,select,textarea{
    color:CanvasText!important;
    background:Canvas!important;
    border-color:CanvasText!important;
  }
  .workspace-header{background:Canvas;color:CanvasText}
}
`;

export function renderWorkspaceHeader(product: string, breadcrumb: string, actions: string): string {
  return `<header class="workspace-header">
  <div class="workspace-wrap">
    <nav class="workspace-breadcrumb" aria-label="Current location">
      <strong><svg width="20" height="20" viewBox="0 0 28 28" aria-hidden="true"><rect width="28" height="28" rx="7" fill="currentColor" opacity=".24"/><path d="M6 14l5 5L22 8" stroke="currentColor" fill="none" stroke-width="3.2" stroke-linecap="round" stroke-linejoin="round"/></svg>${escapeHtml(product)}</strong>
      <small>${escapeHtml(breadcrumb)}</small>
    </nav>
    <div class="workspace-actions">${actions}</div>
  </div>
</header>`;
}
