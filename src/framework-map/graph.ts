import { CucumberExpression, ParameterTypeRegistry } from "@cucumber/cucumber-expressions";
import { parse as parseTags } from "@cucumber/tag-expressions";
import * as path from "node:path";
import { scenarioCaseId, scenarioExampleId } from "../defects/execution-case";
import { OUTLINE_PLACEHOLDER_RE } from "../parsers/outline-values";
import { isOutlineExampleRow } from "../parsers/scenario-display";
import type { OutlineExampleRow, Scenario } from "../types";
import { compareText, escapeRegex, replaceBounded } from "../utils/text";
import type { MapGraph, MapNode } from "../webview/framework-map-protocol";
import { pathTags, type FrameworkStepDefinition, type StepRegistration } from "./matching";
import { MAX_DEFINITIONS, MAX_STEP_TEXT, REDACTED, SECRET_HEADER, ensureFrameworkGraphRoom, frameworkMapLabel, scenarioNodeId } from "./presentation";
import type { HookSite } from "./setup";
import { portablePath } from "./storage";

const MAX_MATCH_CHECKS = 5_000_000;
const exampleSecretLimit = { patterns: 32, characters: MAX_STEP_TEXT };
const codeSecretLimit = { patterns: 1024, characters: 64 * 1024 };

const parameters = new ParameterTypeRegistry();

type TagOptions = { tags?: string | undefined; defaultTags?: string | undefined };

function tagParts(file: string, { tags, defaultTags }: TagOptions) {
  return [...new Set([...pathTags(file), defaultTags, tags].filter((tag): tag is string => !!tag))];
}

function compileTags(file: string, options: TagOptions) {
  const expression = tagParts(file, options).map((tag) => `(${tag})`).join(" and ");
  return { tags: expression ? parseTags(expression) : undefined, tagChecks: expression.length };
}

function compileHook(hook: HookSite) {
  const expressions = hook.gap ? [] : tagParts(hook.node.file, hook);
  const tags = expressions.flatMap(expression => {
    try {return [parseTags(expression)];}
    catch {return [];}
  });
  return { node: hook.node, tags, tagChecks: expressions.reduce((sum, tag) => sum + tag.length, 0) };
}

function compileRegistration(registration: StepRegistration, file: string) {
  try {
    const regex = registration.isRegex ? new RegExp(registration.pattern, registration.flags) : undefined;
    // Stateful literals depend on the runner's matching sequence.
    if (regex?.global || regex?.sticky) {return undefined;}
    const pattern = regex ?? new CucumberExpression(registration.pattern, parameters).regexp;
    return { pattern, ...compileTags(file, registration) };
  } catch {
    // Invalid patterns and parameter types supplied by workspace code are unresolved.
    return undefined;
  }
}

function workspaceFile(root: string, absolute: string): string | undefined {
  if (!path.isAbsolute(absolute)) {return undefined;}
  const relative = path.relative(root, absolute).split(path.sep).join("/");
  return portablePath(relative) ? relative : undefined;
}

export function sourceOrder(a: { file: string; line: number }, b: { file: string; line: number }): number {
  return compareText(a.file, b.file) || a.line - b.line;
}

export function stepDefinitionId(file: string, line: number): string {
  return `definition:${file}:${line}`;
}

export function stepDefinitionTitle(keyword: string, pattern: string): string {
  return frameworkMapLabel(`${keyword} ${pattern}`) || "Step definition";
}

export function stepDefinitionNode(file: string, line: number, keyword: string, pattern: string): MapNode {
  return { id: stepDefinitionId(file, line), type: "Step definition", title: stepDefinitionTitle(keyword, pattern), file, line };
}

type ExampleValues = NonNullable<OutlineExampleRow["exampleValues"]>;
interface HeaderIndex {
  columns: ReadonlyMap<string, number>;
  secrets: ReadonlySet<number>;
}

function exampleIndex(headers: readonly string[], indexes: WeakMap<readonly string[], HeaderIndex>) {
  let index = indexes.get(headers);
  if (!index) {
    const columns = new Map<string, number>();
    const secrets = new Set<number>();
    for (const [column, header] of headers.entries()) {
      if (!columns.has(header)) {columns.set(header, column);}
      if (SECRET_HEADER.test(header)) {secrets.add(column);}
    }
    index = { columns, secrets };
    indexes.set(headers, index);
  }
  return index;
}

function redactLiterals(values: Iterable<string | undefined>, limit: typeof exampleSecretLimit) {
  const secrets = new Set<string>();
  let patternLength = 0;
  for (const value of values) {
    if (!value || secrets.has(value)) {continue;}
    secrets.add(value);
    patternLength += value.length;
    if (secrets.size > limit.patterns || patternLength > limit.characters) {return () => REDACTED;}
  }
  if (!secrets.size) {return undefined;}
  const literal = new RegExp(String.raw`\[redacted\]|` + [...secrets].sort((a, b) => b.length - a.length)
    .map(escapeRegex).join("|"), "g");
  return (text: string) => (text.length > MAX_STEP_TEXT ? text : replaceBounded(text, literal, MAX_STEP_TEXT + 1, () => REDACTED));
}

function* protectedValues(values: ExampleValues, index: HeaderIndex, maxLength = Infinity) {
  for (const column of index.secrets) {
    const value = values.values[column];
    if (value && value.length <= maxLength) {yield value;}
  }
}

function exampleProjection(values: ExampleValues, indexes: WeakMap<readonly string[], HeaderIndex>) {
  const index = exampleIndex(values.headers, indexes);
  const redact = redactLiterals(protectedValues(values, index, MAX_STEP_TEXT), exampleSecretLimit);
  return {
    substitute: (text: string, display = false) => replaceBounded(text, OUTLINE_PLACEHOLDER_RE, MAX_STEP_TEXT + 1, (token) => {
      const column = index.columns.get(token[1] ?? "");
      if (column === undefined) {return token[0];}
      if (display && index.secrets.has(column)) {return REDACTED;}
      return values.values[column] ?? token[0];
    }),
    redact: redact ?? ((text: string) => text),
  };
}

export function protectedLabelRedactor(scenarios: readonly Scenario[]) {
  function* values() {
    const indexes = new WeakMap<readonly string[], HeaderIndex>();
    for (const row of scenarios) {
      if (!isOutlineExampleRow(row) || !row.exampleValues) {continue;}
      yield* protectedValues(row.exampleValues, exampleIndex(row.exampleValues.headers, indexes));
    }
  }
  return redactLiterals(values(), codeSecretLimit);
}

export function redactFocusedCodeLabels(graph: MapGraph, redact: (text: string) => string): void {
  for (const node of graph.nodes) {
    if (node.type === "Scenario" || node.type === "Example" || node.type === "Step" || node.type === "API request"
      || node.id.endsWith(":unread")) {continue;}
    // A shortened declaration title may end with a partial protected value.
    const title = node.title.endsWith("…") ? REDACTED : redact(node.title);
    if (title !== node.title) {node.title = frameworkMapLabel(title);}
  }
}

type MatchOptions = { matchKeywords?: boolean | undefined; hooks?: readonly HookSite[] };

export function buildFrameworkGraph(
  root: string,
  scenarios: readonly Scenario[],
  definitions: readonly FrameworkStepDefinition[],
  options: MatchOptions = {},
): MapGraph {
  return matchFrameworkGraph(root, scenarios, definitions, options).graph;
}

export function matchFrameworkGraph(
  root: string,
  scenarios: readonly Scenario[],
  definitions: readonly FrameworkStepDefinition[],
  options: MatchOptions = {},
) {
  const graph: MapGraph = { schemaVersion: 2, scope: "full", nodes: [], edges: [] };
  const { incomplete } = matchScenarios(root, scenarios, definitions, options, graph);
  return { graph, incomplete };
}

export type SetupSourceMatches = { ids: readonly string[]; incomplete: boolean };

export function matchSetupSources(
  root: string,
  scenarios: readonly Scenario[],
  definitions: readonly FrameworkStepDefinition[],
  options: MatchOptions,
): SetupSourceMatches {
  return matchScenarios(root, scenarios, definitions, options);
}

function matchScenarios(
  root: string,
  scenarios: readonly Scenario[],
  definitions: readonly FrameworkStepDefinition[],
  { matchKeywords = false, hooks = [] }: MatchOptions,
  graph?: MapGraph,
): SetupSourceMatches {
  const sourceIds = new Set<string>();
  let incomplete = false;
  type Candidate = FrameworkStepDefinition & { id: string; file: string; matcher: NonNullable<ReturnType<typeof compileRegistration>> };
  const byLocation = new Map<string, Candidate>();
  for (const definition of definitions) {
    const file = workspaceFile(root, definition.filePath);
    if (!file || !Number.isSafeInteger(definition.line) || definition.line < 0) {continue;}
    const id = stepDefinitionId(file, definition.line + 1);
    if (byLocation.has(id)) {continue;}
    if (byLocation.size === MAX_DEFINITIONS) {throw new Error("Framework Map exceeds the step definition limit.");}
    const matcher = compileRegistration(definition, file);
    if (matcher) {byLocation.set(id, { ...definition, id, file, matcher });}
    else {incomplete = true;}
  }
  const candidates = Array.from(byLocation.values()).sort(sourceOrder);
  const compiledHooks = [...hooks].sort((a, b) => sourceOrder(a.node, b.node)).map(compileHook);
  const requiresTags = compiledHooks.some(hook => hook.tags.length) || candidates.some(({ matcher }) => matcher.tags);
  const matchedHooks = new Map<string, MapNode[]>();
  const emittedHooks = new Set<string>();
  const matchedByText = new Map<string, Candidate[]>();
  const matchedByTags = new Map<string, Map<string, Candidate[]>>();
  let checks = 0;
  const chargeChecks = (count: number) => {
    checks += count;
    if (checks > MAX_MATCH_CHECKS) {throw new Error(`Framework Map exceeds the step matching limit. More than ${MAX_MATCH_CHECKS.toLocaleString("en-US")} checks are needed. Choose fewer feature or step paths.`);}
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
    const id = scenarioNodeId(file, line);
    if (seenScenarios.has(id)) {continue;}
    seenScenarios.add(id);

    const projection = example?.exampleValues && exampleProjection(example.exampleValues, headerIndexes);
    if (graph) {
      const type = example ? "Example" : "Scenario";
      const name = example ? projection?.substitute(example.outlineName, true) ?? example.outlineName : scenario.name;
      const title = frameworkMapLabel(projection?.redact(name) ?? name) || type;
      const caseId = scenarioCaseId(scenario);
      const exampleId = caseId && scenarioExampleId(example?.exampleValues);
      const caseIdentity = caseId && {
        id: caseId,
        ...(example && { outlineLine: example.outlineLineNumber }),
        ...(exampleId && { example: exampleId }),
      };
      ensureFrameworkGraphRoom(graph, 1, 0);
      graph.nodes.push({ id, type, title, file, line, ...(caseIdentity && { caseIdentity }) });
    }

    const tags = requiresTags ? [...new Set([...pathTags(file), ...(scenario.tags ?? [])])].sort() : [];
    const tagKey = JSON.stringify(tags);
    let attached = matchedHooks.get(tagKey);
    if (!attached && compiledHooks.length) {
      chargeChecks(compiledHooks.length);
      attached = compiledHooks.filter(({ tags: expression, tagChecks }) => {
        chargeChecks(tagChecks * tags.length);
        return expression.every(tag => tag.evaluate(tags));
      }).map(({ node }) => node);
      matchedHooks.set(tagKey, attached);
      if (!graph) {for (const hook of attached) {sourceIds.add(hook.id);}}
    }
    if (graph) {
      for (const hook of attached ?? []) {
        const fresh = !emittedHooks.has(hook.id);
        ensureFrameworkGraphRoom(graph, fresh ? 1 : 0, 1);
        if (fresh) {graph.nodes.push(hook); emittedHooks.add(hook.id);}
        graph.edges.push({ from: id, to: hook.id });
      }
    }
    const cached = matchedByTags.get(tagKey);
    const cache = cached ?? new Map<string, Candidate[]>();
    if (!cached) {
      matchedByTags.set(tagKey, cache);
    }
    const findMatches = (text: string, keyword: string): Candidate[] => {
      if (!candidates.length) {return [];}
      const key = `${keyword}\0${text}`;
      const known = cache.get(key);
      if (known) {return known;}
      let matches = matchedByText.get(key);
      if (matches) {
        chargeChecks(matches.length);
      } else {
        chargeChecks(candidates.length);
        matches = candidates.filter(({ keyword: definedKeyword, matcher }) =>
          (!keyword || definedKeyword === "Step" || definedKeyword === keyword) && matcher.pattern.test(text));
        matchedByText.set(key, matches);
      }
      const tagged = tags.length ? matches.filter(({ matcher }) => {
        if (!matcher.tags) {return false;}
        chargeChecks(matcher.tagChecks * tags.length);
        return matcher.tags.evaluate(tags);
      }) : [];
      const selected = tags.length ? (tagged.length ? tagged : matches.filter(({ matcher }) => !matcher.tags)) : matches;
      cache.set(key, selected);
      if (!graph) {for (const { id } of selected) {sourceIds.add(id);}}
      return selected;
    };
    let effectiveKeyword = "";
    const appendSteps = (steps: readonly string[], lines: readonly number[] | undefined, substitute: boolean): void => {
      for (const [index, raw] of steps.entries()) {
        const stepLine = lines?.[index];
        if (stepLine === undefined) {throw new Error("Framework Map is missing a step source location.");}
        const separator = raw.search(/[ \t]/);
        if (separator < 0) {continue;}
        const keyword = raw.slice(0, separator);
        if (matchKeywords && keyword !== "And" && keyword !== "But") {
          effectiveKeyword = keyword === "*" ? "" : keyword;
        }
        const template = raw.slice(separator + 1).trim();
        if (template.length > MAX_STEP_TEXT) {throw new Error("Framework Map exceeds the step text limit.");}
        const text = substitute && projection ? projection.substitute(template) : template;
        if (text.length > MAX_STEP_TEXT) {throw new Error("Framework Map exceeds the step text limit.");}
        if (!graph) {
          chargeChecks(1);
          if (findMatches(text, effectiveKeyword).length !== 1) {incomplete = true;}
          continue;
        }
        const stepId = `step:${file}:${line}:${stepLine}`;
        ensureFrameworkGraphRoom(graph, 1, 1);
        const label = projection?.redact(text) ?? text;
        graph.nodes.push({ id: stepId, type: "Step", title: frameworkMapLabel(`${keyword} ${label}`), file, line: stepLine });
        graph.edges.push({ from: id, to: stepId });

        for (const match of findMatches(text, effectiveKeyword)) {
          const known = definitionNodes.get(match.id);
          const generic = match.isRegex || (projection && projection.redact(match.pattern) !== match.pattern);
          ensureFrameworkGraphRoom(graph, known ? 0 : 1, 1);
          if (!known) {
            const node = stepDefinitionNode(match.file, match.line + 1, match.keyword, generic ? "step definition" : match.pattern);
            definitionNodes.set(match.id, node);
            graph.nodes.push(node);
          } else if (generic) {
            known.title = stepDefinitionTitle(match.keyword, "step definition");
          }
          graph.edges.push({ from: stepId, to: match.id });
        }
      }
    };
    appendSteps(scenario.backgroundSteps ?? [], scenario.backgroundStepLines, false);
    appendSteps(scenario.steps, scenario.stepLines, true);
  }
  return { ids: [...sourceIds], incomplete };
}
