import { insightsCsv } from "./test-insights-csv";
import { buildInsightsReport, historyLimit, recentPattern, resultContext, RESULT_COLOR, STATE_LABEL,
  type CaseHistory } from "./test-insights-model";
import { DAY_MS, INSIGHTS_PERIOD_DAYS, INSIGHTS_RESULT_LIMIT, LEGACY_IMPORT_MATCH, RESULT_LABELS, periodError, utcDay,
  type InsightCatalogRun, type InsightPeriod, type InsightReportRun, type InsightResult, type InsightRun, type InsightSnapshot, type InsightsRequest, type InsightsUpdate,
} from "./test-insights-protocol";

interface ViewState {
  readonly period: string;
  readonly from: string;
  readonly through: string;
  readonly query: string;
  readonly status: string;
  readonly size: string;
  readonly page: number;
  readonly exactCase?: string | undefined;
  readonly run?: string | undefined;
}

interface ViewStorage {
  getState(): ViewState | undefined;
  setState(state: ViewState): void;
}

declare function acquireVsCodeApi(): ViewStorage & { postMessage(message: InsightsRequest): void };

type PopulatedReport = ReturnType<typeof buildInsightsReport>;
type RenderedRun = PopulatedReport["runs"][number];

function element<T extends HTMLElement = HTMLElement>(id: string): T {
  return document.getElementById(id) as T;
}

const button = (id: string): HTMLButtonElement => element(id);
const field = (id: string): HTMLInputElement => element(id);
const choice = (id: string): HTMLSelectElement => element(id);
const number = (value: number): string => value.toLocaleString("en-US");
const counted = (value: number, item: string): string => `${number(value)} ${item}${value === 1 ? "" : "s"}`;
const dateLabel = new Intl.DateTimeFormat("en-GB", { timeZone: "UTC", day: "numeric", month: "short", year: "numeric" });
const runLabel = (id: string): string => `#${id.slice(0, 8)}`;
const originLabel = (run: InsightRun): string => (run.origin === "imported" ? "Imported" : "Specwright");

function duration(ms: number): string {
  const seconds = Math.floor(ms / 1000);
  if (seconds === 0 && ms > 0) {return `${Math.round(ms)}ms`;}
  const parts = [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, seconds % 60];
  return parts.map((value, i) => (value ? `${value}${"hms"[i]}` : "")).filter(Boolean).join(" ") || "0s";
}

function text(parent: HTMLElement, tag: string, value: string, className = ""): HTMLElement {
  const node = document.createElement(tag);
  node.className = className;
  node.textContent = value;
  parent.append(node);
  return node;
}

function historyButton(parent: HTMLElement, run: RenderedRun, index: number, value: string): HTMLButtonElement {
  const node = document.createElement("button");
  node.title = `Run ${runLabel(run.id)} · ${originLabel(run)} · ${dateLabel.format(run.startedAt)} · ${run.title} · ${value}`;
  node.setAttribute("aria-label", node.title);
  node.dataset["index"] = String(index);
  parent.append(node);
  return node;
}

function drawTrend(plot: HTMLElement, runs: readonly RenderedRun[], values: readonly (number | null)[], unit: string): void {
  plot.replaceChildren();
  const measured = values.filter((value): value is number => value !== null);
  if (!measured.length) {
    plot.style.removeProperty("--plot-min-width");
    plot.style.removeProperty("--axis-label-width");
    text(plot, "p", "No tests with a final executed result in this period.", "missing");
    return;
  }
  const max = Math.max(1, ...measured);
  const upper = unit === "%" ? Math.min(100, Math.ceil((max + 1) / 2) * 2) : Math.ceil(max);
  const width = 100 / runs.length;
  const labels = values.map((value) => (value === null ? "N/A" : `${value.toFixed(1)}${unit}`));
  const axisLabels = [upper, upper / 2, 0].map((value) => `${value}${unit}`);
  const characterWidth = 8;
  const labelWidth = characterWidth * Math.max(7, ...labels.map((label) => label.length));
  const printCount = Math.min(4, runs.length);
  const printLabels = new Set(Array.from({ length: printCount }, (_, index) => Math.floor((index + .5) * runs.length / printCount)));
  plot.style.setProperty("--width", `${width}%`);
  plot.style.setProperty("--plot-min-width", `${runs.length * labelWidth}px`);
  plot.style.setProperty("--axis-label-width", `${characterWidth * Math.max(...axisLabels.map((label) => label.length))}px`);
  axisLabels.forEach((label, index) => {
    const rule = text(plot, "div", "", "rule");
    rule.style.top = `${index * 50}%`;
    text(rule, "span", label);
  });
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("viewBox", "0 0 100 100");
  svg.setAttribute("preserveAspectRatio", "none");
  svg.setAttribute("aria-hidden", "true");
  plot.append(svg);
  let points: string[] = [];
  const flush = (): void => {
    if (points.length > 1) {
      const line = document.createElementNS(svg.namespaceURI, "polyline");
      line.setAttribute("points", points.join(" "));
      line.setAttribute("stroke", "var(--series)");
      line.setAttribute("stroke-width", "2.5");
      line.setAttribute("fill", "none");
      line.setAttribute("vector-effect", "non-scaling-stroke");
      svg.append(line);
    }
    points = [];
  };
  runs.forEach((run, index) => {
    const value = values[index] ?? null;
    const x = width * (index + .5);
    const label = labels[index] ?? "N/A";
    const node = historyButton(plot, run, index, value === null ? "No final executed results" : label);
    if (printLabels.has(index)) {node.classList.add("print-label");}
    node.style.left = `${x}%`;
    if (value === null) {
      flush();
      text(node, "span", label, "missing-value");
    } else {
      const y = Math.max(0, 100 * (1 - value / upper));
      points.push(`${x},${y}`);
      node.style.setProperty("--point", `${y}%`);
      text(node, "b", label);
      text(node, "span", "", "point");
    }
    text(node, "small", runLabel(run.id).slice(0, 5));
  });
  flush();
}

class ReportView {
  private catalog: readonly InsightCatalogRun[] = [];
  private data: readonly InsightReportRun[] = [];
  private offlineSelection: string | undefined;
  private model = buildInsightsReport([]);
  private selected = 0;
  private page = 1;
  private pendingPage: number | undefined;
  private matches: readonly InsightResult[] = [];
  private exactCase: string | undefined;
  private focusSelection = false;
  private readonly pagers = Array.from(document.querySelectorAll<HTMLElement>(".pager"));
  private readonly from = field("from");
  private readonly through = field("through");
  private readonly period = choice("period");
  private readonly query = field("query");
  private readonly status = choice("result");
  private readonly singleRun = choice("single-run");
  private readonly runSelection = choice("run-selection");

  constructor(private readonly request?: (message: InsightsRequest) => void, private readonly storage?: ViewStorage) {
    element("limits").textContent = `Up to ${INSIGHTS_PERIOD_DAYS} days · ${number(INSIGHTS_RESULT_LIMIT)} results`;
    this.singleRun.onchange = () => {this.pendingPage = undefined; this.refresh();};
    this.period.onchange = () => {this.pendingPage = undefined; this.preset();};
    this.from.oninput = this.through.oninput = () => {
      this.pendingPage = undefined;
      this.period.value = "custom";
      this.refresh();
    };
    button("resetPeriod").onclick = () => {this.reset();};
    button("cleanup").onclick = () => {
      const run = element("content").hidden ? undefined : this.model.runs[this.selected];
      this.request?.(run ? { type: "cleanup", id: run.id } : { type: "cleanup" });
    };
    button("import").onclick = () => {this.request?.({ type: "import" });};
    if (this.request) {
      this.bindImportHelp(this.request);
      button("report-locations").onclick = () => {this.request?.({ type: "reportLocations" });};
      button("scan-reports").onclick = () => {this.request?.({ type: "scanReports" });};
    }
    for (const type of ["csv", "html", "pdf"] as const) {
      button(type).onclick = () => {this.export(type);};
    }
    this.query.oninput = () => {this.exactCase = undefined; this.findCases();};
    this.status.onchange = () => {this.findCases();};
    choice("size").onchange = () => {this.showPage(1);};
    this.runSelection.onchange = () => {this.select(Number(this.runSelection.value));};
    this.bindSectionNavigation();
    for (const id of ["outcomes", "times", "cases"]) {
      element(id).onclick = (event) => {
        const node = (event.target as HTMLElement).closest<HTMLButtonElement>("button[data-index]");
        if (node) {this.select(Number(node.dataset["index"]), node.closest("tr")?.dataset["case"]);}
      };
    }
    this.pagers.forEach((pager, i) => {this.bindPager(pager, i);});
    const saved = this.storage?.getState();
    if (saved) {this.restore(saved);}
  }

  private restore(saved: ViewState): void {
    this.period.value = saved.period;
    this.from.value = saved.from;
    this.through.value = saved.through;
    this.query.value = saved.query;
    this.status.value = saved.status;
    choice("size").value = saved.size;
    this.exactCase = saved.exactCase;
    this.offlineSelection = saved.run;
    this.pendingPage = saved.page;
  }

  private save(): void {
    this.storage?.setState({
      period: this.period.value, from: this.from.value, through: this.through.value,
      query: this.query.value, status: this.status.value, size: choice("size").value,
      exactCase: this.exactCase, run: this.offlineSelection ?? this.model.runs[this.selected]?.id,
      page: this.pendingPage ?? this.page,
    });
  }

  private bindSectionNavigation(): void {
    for (const link of document.querySelectorAll<HTMLAnchorElement>("#section-navigation a")) {
      link.onclick = (event) => {
        event.preventDefault();
        const target = document.querySelector<HTMLElement>(link.hash);
        target?.scrollIntoView();
        target?.focus({ preventScroll: true });
      };
    }
  }

  public update(message: InsightsUpdate): void {
    if (message.type === "copyImportCommand") {
      element("copy-import-feedback").textContent = message.copied
        ? "Command copied to the clipboard."
        : "Could not copy the command. Select it and copy manually.";
    } else if (message.type === "reportScan") {
      const notice = element("scan-notice");
      notice.textContent = message.notice;
      notice.hidden = !message.notice;
      button("scan-reports").disabled = !message.canScan;
    } else if (message.type === "blockExports") {
      this.disableExports(true);
    } else if (message.type === "storageNotice") {
      this.storageNotice(message.notice);
    } else if (message.type === "catalog") {
      this.catalog = message.runs;
      this.storageNotice(message.notice);
      const selected = message.selected && this.catalog.find((run) => run.id === message.selected);
      if (selected) {
        this.offlineSelection = selected.id;
        this.exactCase = undefined;
        this.query.value = "";
        this.status.value = "";
        this.page = 1;
        this.pendingPage = undefined;
        this.focusSelection = true;
        this.period.value = "custom";
        this.from.value = this.through.value = utcDay(selected.startedAt);
      }
      this.preset(message.passive);
    } else if (message.period.from === this.from.value && message.period.through === this.through.value
      && message.period.runId === this.dates.runId) {
      if (message.type === "report") {
        this.storageNotice(message.notice);
        this.populate(message.runs);
      }
      else if (element("content").hidden) {this.empty(message.message);}
      else {this.storageNotice("Test Insights could not refresh the selected report.");}
    }
  }

  private bindImportHelp(request: (message: InsightsRequest) => void): void {
    const toggle = button("import-help");
    const dialog = element("import-requirements");
    const place = (): void => {
      const trigger = toggle.getBoundingClientRect();
      const bounds = dialog.getBoundingClientRect();
      const margin = 14;
      dialog.style.left = `${Math.max(margin, Math.min(trigger.right - bounds.width, window.innerWidth - bounds.width - margin))}px`;
      dialog.style.top = `${Math.max(margin, Math.min(trigger.bottom + 8, window.innerHeight - bounds.height - margin))}px`;
    };
    const close = (restoreFocus = false): void => {
      dialog.hidden = true;
      toggle.setAttribute("aria-expanded", "false");
      if (restoreFocus) {toggle.focus();}
    };
    toggle.onclick = () => {
      const open = dialog.hidden;
      dialog.hidden = !open;
      toggle.setAttribute("aria-expanded", String(open));
      if (open) {
        element("copy-import-feedback").textContent = "";
        place();
        dialog.focus();
      }
    };
    document.addEventListener("keydown", (event) => {
      if (event.key === "Escape" && !dialog.hidden) {event.preventDefault(); close(true);}
    });
    document.addEventListener("pointerdown", (event) => {
      if (!dialog.hidden && !dialog.contains(event.target as Node) && !toggle.contains(event.target as Node)) {close();}
    });
    window.addEventListener("resize", () => {if (!dialog.hidden) {place();}});
    const sample = button("import-sample");
    const sampleJson = element("import-sample-json");
    sample.onclick = () => {
      const open = sampleJson.hidden;
      sampleJson.hidden = !open;
      sample.setAttribute("aria-expanded", String(open));
      sample.textContent = open ? "Hide sample JSON" : "View sample JSON";
      place();
    };
    const copy = button("copy-import-command");
    copy.onclick = () => {
      element("copy-import-feedback").textContent = "Copying command…";
      request({ type: "copyImportCommand" });
    };
  }

  public loadOffline({ period, runs, notice, selected }: InsightSnapshot): void {
    this.storageNotice(notice);
    this.catalog = this.data = runs;
    this.offlineSelection = selected;
    this.from.value = period.from;
    this.through.value = period.through;
    this.period.value = "custom";
    this.refresh();
  }

  private storageNotice(message: string): void {
    const notice = element("storage-notice");
    notice.textContent = message;
    notice.hidden = !message;
  }

  private get dates(): InsightPeriod {
    const runId = this.singleRun.value;
    return { from: this.from.value, through: this.through.value, ...(runId ? { runId } : {}) };
  }
  private get pageSize(): number {return Number(choice("size").value);}
  private get pages(): number {return Math.max(1, Math.ceil(this.matches.length / this.pageSize));}
  private get latest(): InsightRun | undefined {return this.catalog.at(-1);}

  private inPeriod<T extends InsightRun>(runs: readonly T[], dates = this.dates): T[] {
    return runs.filter((run) => {
      const day = utcDay(run.startedAt);
      return day >= dates.from && day <= dates.through;
    });
  }

  private preset(passive = false): void {
    this.period.disabled = this.from.disabled = this.through.disabled = !this.latest;
    if (!this.latest) {
      this.singleRun.replaceChildren();
      element("single-run-picker").hidden = true;
      this.empty("No reports yet. Run tests in Specwright or import a report from Playwright’s JSON reporter.");
      return;
    }
    const displayed = passive && !element("content").hidden ? this.model.runs[this.selected] : undefined;
    const keep = displayed && this.catalog.find(run => run.id === displayed.id);
    if (this.period.value !== "custom") {
      const through = utcDay(this.latest.startedAt);
      const from = utcDay(Date.parse(through) - (Number(this.period.value) - 1) * DAY_MS);
      const selectedDay = keep && utcDay(keep.startedAt);
      if (selectedDay && (selectedDay < from || selectedDay > through)) {this.period.value = "custom";}
      else {this.from.value = from; this.through.value = through;}
    }
    this.refresh(keep?.id);
  }

  private reset(): void {
    const latest = this.latest;
    if (!latest) {return;}
    const dates = { from: utcDay(Date.parse(utcDay(latest.startedAt)) - 6 * DAY_MS), through: utcDay(latest.startedAt) };
    const count = this.inPeriod(this.catalog, dates).reduce((sum, run) => sum + run.count, 0);
    this.period.value = count > INSIGHTS_RESULT_LIMIT ? "1" : "7";
    this.pendingPage = undefined;
    this.preset();
    this.period.focus();
  }

  private disableExports(disabled: boolean): void {
    for (const id of ["csv", "html", "pdf"]) {button(id).disabled = disabled;}
  }

  private empty(message: string, loading = false): void {
    this.disableExports(true);
    element("content").hidden = true;
    element("notice").hidden = false;
    element("message").textContent = message;
    button("resetPeriod").hidden = !this.latest || loading;
    button("csv").textContent = "Download CSV";
    for (const id of ["scope", "summary", "outcomes", "times", "ranking", "cases", "printCases", "run-selection"]) {
      element(id).replaceChildren();
    }
  }

  private refresh(keep?: string): void {
    this.save();
    const previous = this.offlineSelection ?? keep ?? this.singleRun.value;
    this.singleRun.replaceChildren();
    element("single-run-picker").hidden = true;
    const error = periodError(this.dates);
    if (error) {this.empty(error); return;}
    const range = this.inPeriod(this.catalog);
    if (!range.length) {this.empty("No runs in this period."); return;}
    const count = range.reduce((sum, run) => sum + run.count, 0);
    if (count > INSIGHTS_RESULT_LIMIT) {
      this.singleRun.add(new Option("Choose a run", ""));
      for (const run of range) {
        const label = [runLabel(run.id), run.playwrightSource, run.title, dateLabel.format(run.startedAt), `${number(run.count)} results`]
          .filter(Boolean).join(" · ");
        this.singleRun.add(new Option(label, run.id, false, run.id === previous));
      }
      element("single-run-picker").hidden = false;
      if (!this.singleRun.value) {
        this.empty(`${number(count)} results exceed the ${number(INSIGHTS_RESULT_LIMIT)} limit. Choose one run or a shorter period.`);
        return;
      }
    }
    if (this.request) {
      if (keep) {this.disableExports(true);}
      else {this.empty("Loading the selected report…", true);}
      this.request({ type: "report", period: this.dates });
    } else {
      this.populate(this.inPeriod(this.data));
    }
  }

  private populate(runs: readonly InsightReportRun[]): void {
    if (!runs.length) {this.empty("No runs in this period."); return;}
    const page = this.pendingPage ?? (this.request && !element("content").hidden ? this.page : undefined);
    const selectedId = this.offlineSelection ?? this.model.runs[this.selected]?.id;
    this.offlineSelection = undefined;
    this.model = buildInsightsReport(runs);
    const count = runs.reduce((sum, run) => sum + run.count, 0);
    this.disableExports(!count);
    button("csv").textContent = count ? `CSV · ${counted(count, "result")}` : "Download CSV";
    element("csvTotal").textContent = counted(count, "result");
    element("notice").hidden = true;
    element("content").hidden = false;
    const start = Date.parse(this.from.value), end = Date.parse(this.through.value);
    const dates = start === end ? dateLabel.format(start) : `${dateLabel.format(start)} – ${dateLabel.format(end)}`;
    element("scope").textContent = [dates, counted(runs.length, "run"), counted(count, "result")].join(" · ");
    const days = Math.round((end - start) / DAY_MS) + 1;
    const covered = new Set(runs.map((run) => utcDay(run.startedAt))).size;
    const incomplete = runs.filter((run) => run.state !== "complete").length;
    const coverage = `Runs recorded on ${covered} of ${days} days.`;
    element("coverage").hidden = false;
    element("coverage").textContent = incomplete
      ? `${coverage} ${incomplete} ${incomplete === 1 ? "run has" : "runs have"} incomplete or unavailable results.`
      : coverage;
    const report = this.model.runs;
    drawTrend(element("outcomes"), report, report.map((run) => run.rate), "%");
    drawTrend(element("times"), report, report.map((run) => run.elapsedMs / 60_000), "");
    const first = report[0], last = report.at(-1);
    if (first && last) {
      const change = first.rate !== null && last.rate !== null ? `${(last.rate - first.rate).toFixed(1)} pp` : "No comparison";
      element("failureChange").textContent = first === last ? "One run" : change;
      element("timeChange").textContent = first === last ? "One run" : this.timeDelta(last, first);
    }
    this.runSelection.replaceChildren(...report.map((run, i) => {
      const option = document.createElement("option");
      option.value = String(i);
      option.textContent = [runLabel(run.id), originLabel(run), run.playwrightSource, run.title, dateLabel.format(run.startedAt)]
        .filter(Boolean).join(" · ");
      return option;
    }));
    this.drawRanking();
    const previous = report.findIndex((run) => run.id === selectedId);
    this.select(previous < 0 ? runs.length - 1 : previous);
    this.pendingPage = undefined;
    if (page) {this.showPage(page);}
    if (this.focusSelection) {
      this.focusSelection = false;
      this.runSelection.focus();
    }
  }

  private timeDelta(run: RenderedRun, previous: RenderedRun): string {
    const delta = run.elapsedMs - previous.elapsedMs;
    return `${delta < 0 ? "−" : "+"}${duration(Math.abs(delta))} vs ${runLabel(previous.id)}`;
  }

  private drawRanking(): void {
    const { model } = this;
    const table = element<HTMLTableSectionElement>("ranking");
    table.replaceChildren();
    const container = table.closest("table") as HTMLTableElement;
    container.hidden = !model.frequent.length;
    this.resetTableScroll("ranking");
    const recurring = model.frequent.filter((test) => test.failed > 1).length;
    element("frequent").textContent = model.frequent.length
      ? `${counted(model.frequent.length, "test")} failed at least once. ${number(recurring)} failed in multiple runs. Rates use final executed results.`
      : model.runs.some((run) => run.failures > 0) ? "No failed cases with comparable history in this period." : "No failures recorded in this period.";
    for (const test of model.frequent.slice(0, 5)) {
      const row = table.insertRow();
      const name = row.insertCell();
      const lastFailure = model.runs[test.lastFailed] as RenderedRun;
      const label = text(name, "button", test.name, "ranking-case") as HTMLButtonElement;
      label.title = test.context;
      if (lastFailure.playwrightSource) {
        label.setAttribute("aria-label", `${test.name} · ${lastFailure.playwrightSource}`);
        text(name, "small", lastFailure.playwrightSource, "case-source");
      }
      label.onclick = () => {
        this.query.value = test.name;
        this.status.value = "";
        this.exactCase = test.id;
        this.select(test.lastFailed);
        element("report").scrollIntoView();
        this.query.focus({ preventScroll: true });
      };
      text(name, "small", test.context, "case-context");
      row.insertCell().textContent = `${test.failed} of ${test.executed}`;
      row.insertCell().textContent = `${(100 * test.failed / test.executed).toFixed(1)}%`;
      this.drawHistory(row.insertCell(), test, test.lastFailed, false);
      row.insertCell().textContent = runLabel(lastFailure.id);
      row.insertCell().textContent = [...test.bugs].join(", ") || "None";
    }
  }

  private drawHistory(cell: HTMLTableCellElement, test: CaseHistory, selected: number, interactive: boolean): void {
    const history = text(cell, "div", "", "history");
    const runs = this.model.runs;
    const start = Math.max(0, Math.min(selected - 9, runs.length - 20));
    for (const [offset, run] of runs.slice(start, start + 20).entries()) {
      const i = start + offset;
      const status = test.results.get(i)?.status;
      if (interactive) {
        const node = historyButton(history, run, i, status ? RESULT_LABELS[status] : "No recorded result");
        node.textContent = status ?? "–";
        node.className = status ? RESULT_COLOR[status] : "missing-result";
        node.setAttribute("aria-pressed", String(i === selected));
      } else {
        const mark = text(history, "span", status ?? "–", status ? RESULT_COLOR[status] : "missing-result");
        mark.title = status ? RESULT_LABELS[status] : "No recorded result";
      }
    }
    if (runs.length > 20) {history.title = "20 runs near the selected run. Use Selected run to browse the period.";}
  }

  private drawRows(body: HTMLTableSectionElement, rows: readonly InsightResult[], print: boolean): void {
    body.replaceChildren();
    for (const result of rows) {
      const run = this.model.runs[this.selected] as RenderedRun;
      const limit = historyLimit(run, result);
      const test = limit ? undefined : this.model.cases.get(result.id);
      const row = body.insertRow();
      row.dataset["case"] = result.id;
      const title = row.insertCell();
      title.textContent = result.name;
      title.title = result.source;
      if (run.playwrightSource) {text(title, "small", run.playwrightSource, "case-source");}
      row.insertCell().textContent = resultContext(result) || "N/A";
      row.insertCell().textContent = RESULT_LABELS[result.status];
      row.insertCell().textContent = result.durationMs === null ? "N/A" : duration(result.durationMs);
      const history = row.insertCell();
      if (test) {this.drawHistory(history, test, this.selected, !print);}
      row.insertCell().textContent = test ? recentPattern(test, this.selected, result.status) : limit ?? "";
      row.insertCell().textContent = result.bug ?? "";
    }
  }

  private select(index: number, focusCase?: string): void {
    const run = this.model.runs[index];
    if (!run) {return;}
    this.selected = index;
    this.runSelection.value = String(index);
    const previous = this.model.runs[index - 1];
    const summary = element("summary");
    summary.replaceChildren();
    const cards = [
      ["Selected run", `${originLabel(run)} ${runLabel(run.id)}`, `${run.title} · ${dateLabel.format(run.startedAt)} · ${counted(run.count, "case")}${run.possibleEarlierImport ? ` · ${LEGACY_IMPORT_MATCH}` : ""}`],
      ["Passed", number(run.total.P + run.total.R), `${number(run.total.R)} passed on retry`],
      ["Failed", number(run.failures), `${number(run.total.S)} skipped · ${number(run.total.I)} interrupted`],
      ["Elapsed time", duration(run.elapsedMs), previous ? this.timeDelta(run, previous) : "First run shown"],
    ] as const;
    for (const [label, value, caption] of cards) {
      const card = text(summary, "div", "");
      text(card, "small", label);
      text(card, "strong", value);
      text(card, "small", caption);
    }
    element("heading").textContent = `Run ${runLabel(run.id)} · Test details`;
    for (const node of document.querySelectorAll<HTMLElement>(".plot button")) {
      node.setAttribute("aria-pressed", String(Number(node.dataset["index"]) === index));
    }
    this.drawRows(element("printCases"), run.rows.slice(0, 8), true);
    this.findCases(focusCase);
  }

  private findCases(focusCase?: string): void {
    const run = this.model.runs[this.selected];
    if (!run) {return;}
    const query = this.query.value.trim().toLowerCase();
    this.matches = run.rows.filter((row) => {
      if (this.status.value && row.status !== this.status.value) {return false;}
      if (this.exactCase) {return row.id === this.exactCase;}
      return [row.name, row.source, resultContext(row), row.bug].join(" ").toLowerCase().includes(query);
    });
    const note = `${STATE_LABEL[run.state]} · ${number(run.failures)} failed · ${number(run.total.S)} skipped · ${duration(run.combinedMs)} recorded test time`;
    const result = this.matches.length === 1 ? this.matches[0] : undefined;
    const test = result && !historyLimit(run, result) ? this.model.cases.get(result.id) : undefined;
    const details = element("details");
    details.replaceChildren();
    if (test) {
      text(details, "span", `${test.name} · ${test.failed} failures in ${test.executed} executions`, "screenOnly");
      text(details, "span", note, "printOnly");
    } else {details.textContent = note;}
    const position = focusCase ? this.matches.findIndex(({ id }) => id === focusCase) : -1;
    this.showPage(position < 0 ? 1 : Math.floor(position / this.pageSize) + 1);
    if (position >= 0) {
      element<HTMLTableSectionElement>("cases").rows[position % this.pageSize]
        ?.querySelector<HTMLButtonElement>('[aria-pressed="true"]')?.focus();
    } else if (focusCase) {this.runSelection.focus();}
  }

  private showPage(requested: number): void {
    this.page = Math.min(this.pages, Math.max(1, Math.trunc(requested) || 1));
    const start = (this.page - 1) * this.pageSize;
    const end = Math.min(start + this.pageSize, this.matches.length);
    this.drawRows(element("cases"), this.matches.slice(start, end), false);
    this.resetTableScroll("cases");
    element("empty").hidden = !!this.matches.length;
    for (const pager of this.pagers) {
      const range = pager.querySelector(".range") as HTMLElement;
      range.textContent = this.matches.length
        ? `${number(start + 1)}–${number(end)} of ${counted(this.matches.length, "case")}` : "0 cases";
      const input = pager.querySelector("input") as HTMLInputElement;
      input.value = String(this.page);
      input.max = String(this.pages);
      input.disabled = this.pages === 1;
      const total = pager.querySelector("label span") as HTMLElement;
      total.textContent = String(this.pages);
      for (const node of pager.querySelectorAll("button")) {
        const move = node.dataset["move"];
        node.disabled = move === "first" || move === "prev" ? this.page === 1 : this.page === this.pages;
      }
    }
    this.save();
  }

  private resetTableScroll(id: "ranking" | "cases"): void {
    const scroll = element(id).closest<HTMLElement>(".scroll");
    if (!scroll) {return;}
    scroll.scrollTop = 0;
    scroll.scrollLeft = 0;
  }

  private bindPager(pager: HTMLElement, index: number): void {
    pager.append(element<HTMLTemplateElement>("pagination").content.cloneNode(true));
    const input = pager.querySelector("input") as HTMLInputElement;
    const navigate = (target: number): void => {
      this.showPage(target);
      if (index === 1) {
        element("report").scrollIntoView();
        const top = document.querySelector<HTMLInputElement>(".pager input") as HTMLInputElement;
        top.focus({ preventScroll: true });
      }
    };
    pager.onclick = (event) => {
      const move = (event.target as HTMLElement).dataset["move"];
      const choices = new Map([["first", 1], ["prev", this.page - 1], ["next", this.page + 1], ["last", this.pages]]);
      const target = move && choices.get(move);
      if (typeof target === "number") {navigate(target);}
    };
    input.onchange = () => {navigate(input.valueAsNumber);};
    input.onkeydown = (event) => {if (event.key === "Enter") {input.blur();}};
  }

  private export(type: "csv" | "html" | "pdf"): void {
    if (this.request) {
      const selected = this.model.runs[this.selected]?.id;
      this.request({ type, period: this.dates, ...(selected ? { selected } : {}) });
      return;
    }
    if (type === "pdf") {window.print(); return;}
    const a = document.createElement("a");
    const url = URL.createObjectURL(new Blob([insightsCsv(this.model.runs)], { type: "text/csv;charset=utf-8" }));
    a.href = url;
    a.download = `test-insights-${this.from.value}-to-${this.through.value}.csv`;
    a.click();
    setTimeout(() => {URL.revokeObjectURL(url);}, 1000);
  }
}

const offline = document.getElementById("offline-report") as HTMLTemplateElement | null;
if (offline) {
  const bytes = Uint8Array.from(atob(offline.content.textContent as string), (character) => character.charCodeAt(0));
  const data = JSON.parse(new TextDecoder().decode(bytes)) as InsightSnapshot;
  new ReportView().loadOffline(data);
} else {
  const vscode = acquireVsCodeApi();
  const view = new ReportView((message) => {vscode.postMessage(message);}, vscode);
  window.addEventListener("message", (event: MessageEvent<InsightsUpdate>) => {view.update(event.data);});
  vscode.postMessage({ type: "ready" });
}
