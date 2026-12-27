import { FeatureParser, isOutlineExampleRow } from "../parsers/feature-parser";
import { OutlineExampleRow, OutlineStub, RegularScenario, Scenario } from "../types/index";
import { countLabel, detailsTag, renderFooter, renderMasthead } from "./brand";
import { codeSpan, compareText, portableSource, tableCell } from "./catalog-text";
import { escapeHtml } from "./html-escape";
import { MarkdownSlugger } from "./markdown-slugger";

interface FeatureInput {
  pathRel: string;
  rawText: string;
}

interface ScenarioSection {
  folderName?: string;
  features: FeatureInput[];
}

interface ScenarioOptions {
  tagFilter?: string[] | undefined;
  filterNote?: string | undefined;
  brandLine?: string | undefined;
  collapsed?: boolean | undefined;
}

type Unit =
  | { kind: "regular"; sortLine: number; scenario: RegularScenario }
  | { kind: "stub"; sortLine: number; scenario: OutlineStub }
  | { kind: "outline"; sortLine: number; rows: OutlineExampleRow[] };

interface PreparedFeature {
  pathRel: string;
  title: string | null;
  units: Unit[];
  rawLines: string[];
}

interface PreparedSection {
  folderName?: string | undefined;
  features: PreparedFeature[];
}

/** Per-feature counts backing one Summary-table row. */
interface FeatureCounts {
  regular: number;
  outlines: number;
  exampleRows: number;
  /** Runnable scenarios: regular + expanded example rows. */
  total: number;
}

export function renderScenariosMarkdown(
  sections: ScenarioSection[],
  options?: ScenarioOptions,
): string {
  const tagFilter = options?.tagFilter;
  const filterNote = options?.filterNote;
  const filter =
    tagFilter && tagFilter.length > 0 ? new Set(tagFilter) : undefined;

  const multiRoot = sections.length > 1;
  const parser = FeatureParser.create();
  const prepared = sections.map((section) => prepareSection(parser, section, filter));

  const collapsed = options?.collapsed;
  const featureLevel = multiRoot ? "###" : "##";
  const scenarioLevel = multiRoot ? "####" : "###";

  const grand = grandCounts(prepared);
  const tags = sortedTagCounts(prepared);
  const tagCount = tags.length;
  const stats = [
    countLabel(grand.featureCount, "feature"),
    countLabel(grand.total, "scenario"),
  ];
  if (tagCount > 0) {stats.push(countLabel(tagCount, "tag"));}

  const out: string[] = renderMasthead("Feature Catalog", {
    brandLine: options?.brandLine,
    stats,
  });
  const slugger = new MarkdownSlugger();
  slugger.slug("Feature Catalog");
  if (multiRoot || grand.featureCount) {slugger.slug("Contents");}
  slugger.slug("Summary");
  if (tagCount) {
    slugger.slug("Tags");
    slugger.slug("Browse by tag");
  }

  const body: string[] = [];
  const contents: string[] = [];
  const featureLinks = new Map<PreparedFeature, string>();
  for (const section of prepared) {
    if (multiRoot) {
      const folder = section.folderName?.trim() ? section.folderName.trim() : "Workspace";
      const { link, heading } = slugger.linkedHeading("##", folder);
      contents.push(`- ${link}`);
      pushBlock(body, [heading]);
    }
    for (const feature of section.features) {
      const title = feature.title ?? feature.pathRel;
      const { link, heading } = slugger.linkedHeading(featureLevel, title);
      featureLinks.set(feature, link);
      contents.push(`${multiRoot ? "  " : ""}- ${link}`);
      pushBlock(body, renderFeature(feature, heading, scenarioLevel, slugger, collapsed));
    }
  }
  if (contents.length) {pushBlock(out, ["## Contents", ...contents]);}
  pushBlock(out, renderSummary(prepared, multiRoot, filterNote, collapsed));
  pushBlock(out, renderTags(tags, collapsed));
  pushBlock(out, renderTagIndex(featureLinks, tags, collapsed));
  pushBlock(out, body);
  pushBlock(out, renderFooter(stats));

  return `${out.join("\n")}\n`;
}

function prepareSection(
  parser: FeatureParser,
  section: ScenarioSection,
  filter: Set<string> | undefined,
): PreparedSection {
  const collected: PreparedFeature[] = [];
  for (const feature of section.features) {
    const parsed = parser.parseFeatureContent(feature.rawText);
    const rawLines = feature.rawText.split("\n");
    const pathRel = portableSource(feature.pathRel);
    if (!parsed) {
      // A tag filter can never include a feature we couldn't parse (no tags to match).
      if (filter) {continue;}
      collected.push({ pathRel, title: null, units: [], rawLines });
      continue;
    }
    const units = buildUnits(parsed.scenarios).filter((u) => unitMatches(u, filter));
    if (filter && units.length === 0) {continue;}
    collected.push({ pathRel, title: parsed.feature, units, rawLines });
  }
  collected.sort((a, b) => compareText(a.pathRel, b.pathRel));
  return { folderName: section.folderName, features: collected };
}

function featureCounts(feature: PreparedFeature): FeatureCounts {
  let regular = 0;
  let outlines = 0;
  let exampleRows = 0;
  for (const unit of feature.units) {
    if (unit.kind === "regular") {
      regular += 1;
    } else if (unit.kind === "stub") {
      outlines += 1;
    } else {
      outlines += 1;
      exampleRows += unit.rows.length;
    }
  }
  return { regular, outlines, exampleRows, total: regular + exampleRows };
}

/** Catalog-wide totals, including a feature headcount, for the masthead/footer captions. */
function grandCounts(sections: PreparedSection[]): FeatureCounts & { featureCount: number } {
  const grand = { featureCount: 0, regular: 0, outlines: 0, exampleRows: 0, total: 0 };
  for (const section of sections) {
    for (const feature of section.features) {
      grand.featureCount += 1;
      const c = featureCounts(feature);
      grand.regular += c.regular;
      grand.outlines += c.outlines;
      grand.exampleRows += c.exampleRows;
      grand.total += c.total;
    }
  }
  return grand;
}

/**
 * Collapsible per-feature Summary table with a grand-total row. The Total column counts
 * runnable scenarios (regular + expanded example rows); outline declarations are broken out
 * separately so the table explains the Total rather than mystifying it.
 */
function renderSummary(
  sections: PreparedSection[],
  multiRoot: boolean,
  filterNote?: string,
  collapsed?: boolean,
): string[] {
  const lines = [
    detailsTag(collapsed),
    "<summary><strong>Summary</strong></summary>",
    "",
    "## Summary",
  ];
  if (filterNote) {
    lines.push(`_${escapeHtml(filterNote)}_`, "");
  }

  const folderCol = multiRoot ? "| Folder " : "";
  const folderSep = multiRoot ? "|---" : "";
  lines.push(
    `${folderCol}| Feature | Regular | Outlines | Example rows | Total |`,
    `${folderSep}|---|---:|---:|---:|---:|`,
  );

  const grand: FeatureCounts = { regular: 0, outlines: 0, exampleRows: 0, total: 0 };
  for (const section of sections) {
    for (const feature of section.features) {
      const c = featureCounts(feature);
      grand.regular += c.regular;
      grand.outlines += c.outlines;
      grand.exampleRows += c.exampleRows;
      grand.total += c.total;
      const folder = multiRoot ? `| ${tableCell(section.folderName ?? "")} ` : "";
      const name = tableCell(feature.title ?? feature.pathRel);
      lines.push(
        `${folder}| ${name} | ${c.regular} | ${c.outlines} | ${c.exampleRows} | ${c.total} |`,
      );
    }
  }
  const totalFolder = multiRoot ? "| " : "";
  lines.push(
    `${totalFolder}| **Total** | **${grand.regular}** | **${grand.outlines}** | **${grand.exampleRows}** | **${grand.total}** |`,
    "",
    "</details>",
  );
  return lines;
}

function collectTagCounts(sections: PreparedSection[]): Map<string, number> {
  const tagCounts = new Map<string, number>();
  const scenarios = sections
    .flatMap((s) => s.features)
    .flatMap((f) => f.units)
    .flatMap((u) => unitScenarios(u));
  for (const scenario of scenarios) {
    for (const tag of scenario.tags ?? []) {
      tagCounts.set(tag, (tagCounts.get(tag) ?? 0) + 1);
    }
  }
  return tagCounts;
}

/** Tags sorted for display: most-used first, ties broken alphabetically. */
function sortedTagCounts(sections: PreparedSection[]): Array<[string, number]> {
  return [...collectTagCounts(sections).entries()].sort(
    (a, b) => b[1] - a[1] || compareText(a[0], b[0]),
  );
}

/** Collapsible tag-frequency table; omitted entirely when the catalog carries no tags. */
function renderTags(sorted: Array<[string, number]>, collapsed?: boolean): string[] {
  if (sorted.length === 0) {return [];}

  // Two Tag/Count pairs per row so a long tag list stays compact instead of one tall column.
  const lines = [
    detailsTag(collapsed),
    "<summary><strong>Tags</strong></summary>",
    "",
    "## Tags",
    "| Tag | Count | Tag | Count |",
    "|---|---:|---|---:|",
  ];
  for (let i = 0; i < sorted.length; i += 2) {
    const left = sorted[i];
    if (!left) {continue;}
    const right = sorted[i + 1];
    const rightCells = right ? `${tableCell(right[0])} | ${right[1]}` : " | ";
    lines.push(`| ${tableCell(left[0])} | ${left[1]} | ${rightCells} |`);
  }
  lines.push("", "</details>");
  return lines;
}

/**
 * Collapsible "Browse by tag" index: under each tag, links to the features that carry it, so a
 * reader can navigate the catalog by tag. Features are deduped per tag and link to the anchors
 * the feature headings already own. Omitted when the catalog carries no tags.
 */
function renderTagIndex(
  featureLinks: ReadonlyMap<PreparedFeature, string>,
  sorted: Array<[string, number]>,
  collapsed?: boolean,
): string[] {
  if (sorted.length === 0) {return [];}

  const featuresByTag = new Map<string, string[]>();
  for (const [feature, link] of featureLinks) {
    const featureTags = new Set(
      feature.units.flatMap((u) => unitScenarios(u)).flatMap((s) => s.tags ?? []),
    );
    for (const tag of featureTags) {
      const list = featuresByTag.get(tag) ?? [];
      list.push(link);
      featuresByTag.set(tag, list);
    }
  }

  const lines = [
    detailsTag(collapsed),
    "<summary><strong>Browse by tag</strong></summary>",
    "",
    "## Browse by tag",
  ];
  for (const [tag] of sorted) {
    lines.push(`- **${escapeHtml(tag)}**`);
    for (const link of featuresByTag.get(tag) ?? []) {lines.push(`  - ${link}`);}
  }
  lines.push("", "</details>");
  return lines;
}

function renderFeature(
  feature: PreparedFeature,
  heading: string,
  scenarioLevel: string,
  slugger: MarkdownSlugger,
  collapsed?: boolean,
): string[] {
  if (feature.title === null) {
    return [heading, "", "_Could not parse_"];
  }
  const title = escapeHtml(feature.title);
  const units = [...feature.units].sort((a, b) => a.sortLine - b.sortLine);
  const count = countLabel(units.length, "scenario");
  // The heading lives inside the details block so its anchor exists; the blank lines after
  // <summary> and before </details> are required for the inner Markdown to render.
  const lines = [
    detailsTag(collapsed),
    `<summary><strong>${title}</strong>: ${count}</summary>`,
    "",
    heading,
    codeSpan(feature.pathRel),
  ];
  for (const unit of units) {
    const rendered = renderUnit(unit, scenarioLevel, feature.rawLines, slugger);
    if (rendered.length > 0) {lines.push("", ...rendered);}
  }
  lines.push("", "</details>");
  return lines;
}

function buildUnits(scenarios: Scenario[]): Unit[] {
  const units: Unit[] = [];
  const outlines = new Map<number, OutlineExampleRow[]>();
  for (const s of scenarios) {
    if (!s.isScenarioOutline) {
      units.push({ kind: "regular", sortLine: s.line, scenario: s });
    } else if (isOutlineExampleRow(s)) {
      let rows = outlines.get(s.outlineLineNumber);
      if (!rows) {
        rows = [];
        outlines.set(s.outlineLineNumber, rows);
        units.push({ kind: "outline", sortLine: s.outlineLineNumber, rows });
      }
      rows.push(s);
    } else {
      units.push({ kind: "stub", sortLine: s.outlineLineNumber, scenario: s });
    }
  }
  return units;
}

function unitScenarios(unit: Unit): Scenario[] {
  return unit.kind === "outline" ? unit.rows : [unit.scenario];
}

function unitMatches(unit: Unit, filter: Set<string> | undefined): boolean {
  if (!filter) {return true;}
  for (const s of unitScenarios(unit)) {
    for (const tag of s.tags ?? []) {
      if (filter.has(tag)) {return true;}
    }
  }
  return false;
}

function renderUnit(unit: Unit, scenarioLevel: string, rawLines: string[], slugger: MarkdownSlugger): string[] {
  const heading = (title: string) => {
    slugger.slug(title);
    return `${scenarioLevel} ${escapeHtml(title)}`;
  };
  if (unit.kind === "regular") {
    return renderScenarioLines(
      heading(`Scenario: ${unit.scenario.name}`),
      unit.scenario.tags ?? [],
      unit.scenario.steps,
    );
  }
  if (unit.kind === "stub") {
    const lines = renderScenarioLines(
      heading(`Scenario Outline: ${unit.scenario.outlineName}`),
      unit.scenario.tags ?? [],
      unit.scenario.steps,
    );
    lines.push("", "_No examples_");
    return lines;
  }

  const first = unit.rows[0];
  if (!first) {return [];}
  const lines = renderScenarioLines(
    heading(`Scenario Outline: ${first.outlineName}`),
    outlineLevelTags(first),
    first.steps,
  );
  const seenBlocks = new Set<number>();
  for (const row of unit.rows) {
    if (seenBlocks.has(row.examplesBlockLineNumber)) {continue;}
    seenBlocks.add(row.examplesBlockLineNumber);
    // The verbatim table goes inside a fence: alignment survives exactly and the raw `<...>`
    // header/cell text needs no escaping there.
    lines.push(
      "",
      examplesLabel(row),
      "```",
      ...examplesTable(rawLines, unit.rows.filter((r) => r.examplesBlockLineNumber === row.examplesBlockLineNumber)),
      "```",
    );
  }
  return lines;
}

function renderScenarioLines(heading: string, tags: string[], steps: string[]): string[] {
  const lines = [heading];
  if (tags.length > 0) {lines.push(`Tags: ${tags.join(" ")}`);}
  // Steps are prose list items, so outline placeholders like `<user>` must be entity-escaped
  // or the renderer swallows them as HTML tags.
  for (const step of steps) {lines.push(`- ${escapeHtml(step)}`);}
  return lines;
}

// Example rows carry the outline's tags plus their own examples-block tags; strip the block
// tags so the heading shows just the outline-level tags.
function outlineLevelTags(row: OutlineExampleRow): string[] {
  const tags = row.tags ?? [];
  const blockCount = row.examplesBlockTags?.length ?? 0;
  return blockCount > 0 ? tags.slice(0, tags.length - blockCount) : tags;
}

function examplesLabel(row: OutlineExampleRow): string {
  return row.examplesBlockName ? `Examples: ${escapeHtml(row.examplesBlockName)}` : "Examples:";
}

// The table is copied straight from the source so cell alignment survives. The parsed rows say
// which lines belong to it, so the table always agrees with the Summary counts.
function examplesTable(rawLines: string[], rows: OutlineExampleRow[]): string[] {
  const block = rows[0]?.examplesBlockLineNumber ?? 0;
  const header = rawLines.slice(block).map((line) => line.trim())
    .find((line) => line.startsWith("|") && line.endsWith("|"));
  return [header ?? "", ...rows.map((row) => (rawLines[row.lineNumber - 1] ?? "").trim())];
}

function pushBlock(out: string[], block: string[]): void {
  if (block.length === 0) {return;}
  if (out.length > 0) {out.push("");}
  for (const line of block) {out.push(line);}
}
