import * as path from "node:path";
import { isOutlineExampleRow, scenarioDisplayName } from "../parsers/scenario-display";
import type { ParsedStepDefWithFile, StepResolver } from "../providers/step-resolver";
import type { OutlineExampleRow, Scenario } from "../types";
import { replaceBounded, scrubJwtLike, truncate } from "../utils/text";
import type { MapGraph, MapNode } from "../webview/framework-map-protocol";
import { portablePath } from "./storage";

const MAX_NODES = 50_000;
const MAX_EDGES = 100_000;
const MAX_MATCH_CHECKS = 5_000_000;
const MAX_STEP_TEXT = 4096;
const MAX_TITLE = 300;
const MAX_SECRET_PATTERNS = 32;
const REDACTED = "[redacted]";
const SECRET_KEY = String.raw`(?:authorization|(?:client[ _-]?)?secret|(?:aws[ _-]?)?secret[ _-]?access[ _-]?key|pass(?:word|wd|phrase)|pwd|(?:(?:access|auth|bearer|id|refresh|session)[ _-]?)?token|(?:x[_-])?api[ _-]?key|private[ _-]?key|cookie)`;
const SECRET_HEADER = new RegExp(`^${SECRET_KEY}$`, "i");
const SECRET_ASSIGNMENT = new RegExp(
  String.raw`(\b${SECRET_KEY}(?:(?:["'])?\s*[:=]\s*|\s+(?=["'])))(?:"(?:\\[\s\S]|[^"\\])*(?:"|$)|'(?:\\[\s\S]|[^'\\])*(?:'|$)|[^\s"'<,;&]+)`, "gi",
);

export function frameworkMapLabel(text: string): string {
  if (text.length > MAX_STEP_TEXT) {return "[long label]";}
  return truncate(scrubJwtLike(text
    .replace(/\b(?:Bearer|Basic)\s+[A-Za-z0-9+/_=.-]+/gi, "[redacted]")
    .replace(/\b(?:gh[pousr]_|github_pat_|sk-(?:proj-|svcacct-)?|sk_(?:live|test)_|xox[baprs]-)[A-Za-z\d_-]{16,}\b/g, "[redacted]")
    .replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*/g, "[redacted]")
    .replace(/(\b(?:https?|wss?):\/\/)[^\s/@]+@/gi, "$1[redacted]@")
    .replace(SECRET_ASSIGNMENT, "$1[redacted]")
    .replace(/[\s\x00-\x1f\x7f]+/g, " ").trim()), MAX_TITLE);
}

export function ensureFrameworkGraphRoom(graph: MapGraph, nodes: number, edges: number): void {
  if (graph.nodes.length + nodes > MAX_NODES || graph.edges.length + edges > MAX_EDGES) {
    throw new Error("Framework Map exceeds the node or connection limit.");
  }
}

function workspaceFile(root: string, absolute: string): string | undefined {
  if (!path.isAbsolute(absolute)) {return undefined;}
  const relative = path.relative(root, absolute).split(path.sep).join("/");
  return portablePath(relative) ? relative : undefined;
}

function sourceOrder(a: { file: string; line: number }, b: { file: string; line: number }): number {
  return a.file < b.file ? -1 : a.file > b.file ? 1 : a.line - b.line;
}

function definitionTitle(def: ParsedStepDefWithFile, pattern: string): string {
  return frameworkMapLabel(def.keyword ? `${def.keyword} ${pattern}` : pattern) || "Step definition";
}

type ExampleValues = NonNullable<OutlineExampleRow["exampleValues"]>;
interface HeaderIndex {
  columns: ReadonlyMap<string, number>;
  secrets: ReadonlySet<number>;
}

function exampleProjection(values: ExampleValues, indexes: WeakMap<readonly string[], HeaderIndex>) {
  let index = indexes.get(values.headers);
  if (!index) {
    const columns = new Map<string, number>();
    const secrets = new Set<number>();
    for (const [column, header] of values.headers.entries()) {
      if (!columns.has(header)) {columns.set(header, column);}
      if (SECRET_HEADER.test(header)) {secrets.add(column);}
    }
    index = { columns, secrets };
    indexes.set(values.headers, index);
  }

  const secrets = new Set<string>();
  let patternLength = 0;
  for (const column of index.secrets) {
    const value = values.values[column];
    if (!value || value.length > MAX_STEP_TEXT || secrets.has(value)) {continue;}
    secrets.add(value);
    patternLength += value.length;
    if (secrets.size > MAX_SECRET_PATTERNS || patternLength > MAX_STEP_TEXT) {break;}
  }
  const tooManySecrets = secrets.size > MAX_SECRET_PATTERNS || patternLength > MAX_STEP_TEXT;
  const literal = !tooManySecrets && secrets.size
    ? new RegExp(String.raw`\[redacted\]|` + [...secrets].sort((a, b) => b.length - a.length)
      .map((value) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|"), "g")
    : undefined;

  return {
    substitute: (text: string, display = false) => replaceBounded(text, /<([^<>]+)>/g, MAX_STEP_TEXT + 1, (token) => {
      const column = index.columns.get(token[1] ?? "");
      if (column === undefined) {return token[0];}
      if (display && index.secrets.has(column)) {return REDACTED;}
      return values.values[column] ?? token[0];
    }),
    redact: (text: string) => {
      if (tooManySecrets) {return REDACTED;}
      if (!literal || text.length > MAX_STEP_TEXT) {return text;}
      return replaceBounded(text, literal, MAX_STEP_TEXT + 1, () => REDACTED);
    },
  };
}

export function buildFrameworkGraph(
  root: string,
  scenarios: readonly Scenario[],
  definitions: readonly ParsedStepDefWithFile[],
  resolver: Pick<StepResolver, "findStepMatches">,
): MapGraph {
  const graph: MapGraph = { schemaVersion: 1, scope: "full", nodes: [], edges: [] };
  const byLocation = new Map<string, ParsedStepDefWithFile & { id: string; file: string }>();
  for (const definition of definitions) {
    const file = workspaceFile(root, definition.filePath);
    if (!file || !Number.isSafeInteger(definition.line) || definition.line < 0) {continue;}
    const id = `definition:${file}:${definition.line + 1}`;
    if (byLocation.has(id)) {continue;}
    if (byLocation.size === MAX_NODES) {throw new Error("Framework Map exceeds the step definition limit.");}
    byLocation.set(id, { ...definition, id, file, regex: new RegExp(definition.regex) });
  }
  const candidates = Array.from(byLocation.values()).sort(sourceOrder);
  const statefulCandidates = candidates.filter(({ regex }) => regex.global || regex.sticky);
  const matchedByText = new Map<string, typeof candidates>();
  let checks = 0;
  const findMatches = (stepText: string): typeof candidates => {
    if (candidates.length === 0) {return [];}
    const known = matchedByText.get(stepText);
    if (known) {return known;}
    checks += candidates.length;
    if (checks > MAX_MATCH_CHECKS) {throw new Error("Framework Map exceeds the step matching limit.");}
    const matches = resolver.findStepMatches(stepText, candidates);
    for (const { regex } of statefulCandidates) {regex.lastIndex = 0;}
    matchedByText.set(stepText, matches);
    return matches;
  };

  const seenScenarios = new Set<string>();
  const definitionNodes = new Map<string, MapNode>();
  const headerIndexes = new WeakMap<readonly string[], HeaderIndex>();
  const leaves = scenarios.flatMap((scenario) => {
    const file = workspaceFile(root, scenario.filePath);
    const line = scenario.lineNumber;
    return file && Number.isSafeInteger(line) && line > 0 ? [{ scenario, file, line }] : [];
  }).sort(sourceOrder);

  for (const { scenario, file, line } of leaves) {
    const example = isOutlineExampleRow(scenario) ? scenario : undefined;
    const type = example ? "Example" : "Scenario";
    const id = `scenario:${file}:${line}`;
    if (seenScenarios.has(id)) {continue;}
    seenScenarios.add(id);

    const projection = example?.exampleValues && exampleProjection(example.exampleValues, headerIndexes);
    const substituted = projection && example
      ? { ...example, substitutedName: projection.substitute(example.outlineName, true) }
      : scenario;
    const name = scenarioDisplayName(substituted);
    const title = frameworkMapLabel(projection?.redact(name) ?? name) || type;
    ensureFrameworkGraphRoom(graph, 1, 0);
    graph.nodes.push({ id, type, title, file, line });

    const appendSteps = (steps: readonly string[], lines: readonly number[] | undefined, substitute: boolean): void => {
      for (const [index, raw] of steps.entries()) {
        const stepLine = lines?.[index];
        if (stepLine === undefined) {throw new Error("Framework Map is missing a step source location.");}
        const separator = raw.search(/[ \t]/);
        if (separator < 0) {continue;}
        const keyword = raw.slice(0, separator);
        const template = raw.slice(separator + 1).trim();
        if (template.length > MAX_STEP_TEXT) {throw new Error("Framework Map exceeds the step text limit.");}
        const text = substitute && projection ? projection.substitute(template) : template;
        if (text.length > MAX_STEP_TEXT) {throw new Error("Framework Map exceeds the step text limit.");}
        const stepId = `step:${file}:${line}:${stepLine}`;
        ensureFrameworkGraphRoom(graph, 1, 1);
        const label = projection?.redact(text) ?? text;
        graph.nodes.push({ id: stepId, type: "Step", title: frameworkMapLabel(`${keyword} ${label}`), file, line: stepLine });
        graph.edges.push({ from: id, to: stepId });

        for (const match of findMatches(text)) {
          const known = definitionNodes.get(match.id);
          const generic = match.isRegex || (projection && projection.redact(match.pattern) !== match.pattern);
          ensureFrameworkGraphRoom(graph, known ? 0 : 1, 1);
          if (!known) {
            const node: MapNode = { id: match.id, type: "Step definition", title: definitionTitle(match, generic ? "step definition" : match.pattern),
              file: match.file, line: match.line + 1 };
            definitionNodes.set(match.id, node);
            graph.nodes.push(node);
          } else if (generic) {
            known.title = definitionTitle(match, "step definition");
          }
          graph.edges.push({ from: stepId, to: match.id });
        }
      }
    };
    appendSteps(scenario.backgroundSteps ?? [], scenario.backgroundStepLines, false);
    appendSteps(scenario.steps, scenario.stepLines, true);
  }
  return graph;
}
