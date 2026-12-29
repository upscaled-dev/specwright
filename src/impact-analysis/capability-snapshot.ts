import { redactSharedEvidenceText } from "../framework-map/presentation";
import { FrameworkRetrieval, maxEvidenceDepth } from "../framework-map/retrieval";
import { portablePath, serializeGraph } from "../framework-map/storage";
import { runtimeAttemptIdentity, validRuntimeObservations } from "./runtime-observations";
import { isImpactSource, sameImpactSource } from "./snapshot";
import { validSharedRule } from "./team-knowledge";
import { criterionTag } from "../stories/criterion-id";
import type { RunArtifact } from "../traceability/contracts";
import { samePath } from "../utils/path-keys";
import { capabilityExampleLimit, capabilityFilterLimit, matchesCapability, validCapabilityDates, type CapabilityDates, type CapabilityExample, type CapabilityNode,
  type CapabilityObservation, type CapabilityPaths, type CapabilityPin, type CapabilitySnapshot } from "../webview/impact-capability-protocol";
import { MAP_TYPES, type MapNode } from "../webview/framework-map-protocol";
import { validKnowledgeScope } from "../webview/impact-knowledge-protocol";
import { validTraceEnvironment, type RuntimeAttempt } from "../webview/impact-protocol";
import { exact, nonEmptyText, record } from "../webview/protocol-validation";

export const capabilityFileBytes = 4 * 1024 * 1024;
const nodeLimit = 15_000;
const edgeLimit = 25_000;
const observationLimit = 128;
const caseKey = ({ file, line }: Pick<CapabilityExample, "file" | "line">) => `${file}:${line}`;
const absoluteText = /(^|[\s="'(:@{]|\[)(?:[a-z]:[\\/]|[\\/]+(?=[^\s/\\]))[^\s)\]}]+/giu;
const queryValues = /([?&][^=&#\s"'<>]+=[ \t]*)[^&#\s"'<>]*/gu;
const credentialWording = /\b(?:pass(?:word|phrase|wd)|pin|secret|(?:api|private)[-_ ]?key|(?:(?:access|session|refresh)[-_ ]?)?token)\b/iu;
const quotedValue = /["“”]|(?<![\p{L}\p{N}])['‘’]/u;
const quotedText = /"(?:[^"\\]|\\(?:.|$))*(?:"|$)|(?<![\p{L}\p{N}])'(?:[^'\\]|\\(?:.|$))*(?:'|$)|“[^”]*(?:”|$)|(?<![\p{L}\p{N}])‘[^’]*(?:’|$)/gu;
const sensitiveLabel = "[sensitive label]";

export function capabilityText(text: string, limit = 400): string {
  if (credentialWording.test(text) && quotedValue.test(text)) {return sensitiveLabel;}
  return redactSharedEvidenceText(text).replace(absoluteText, "$1[path]").replace(queryValues, "$1[redacted]").trim().slice(0, limit);
}

function pathLabel(text: string, type: MapNode["type"]): string {
  if (type !== "Step" && type !== "Step definition") {return capabilityText(text);}
  return credentialWording.test(text) ? sensitiveLabel : capabilityText(text.replace(quotedText, "[redacted]"));
}

export function capabilityFilter(filter: string): string {
  return capabilityText(filter).toLowerCase();
}

export function withinCapabilityDates(timestamp: number, dates: CapabilityDates): boolean {
  return (!dates.from || timestamp >= Date.parse(`${dates.from}T00:00:00.000Z`)) &&
    (!dates.to || timestamp < Date.parse(`${dates.to}T00:00:00.000Z`) + 86_400_000);
}

type CapabilitySeed = { readonly node: MapNode; readonly selected: boolean };

export function capabilityPaths(retrieval: FrameworkRetrieval, seeds: readonly CapabilitySeed[], nodesMax = nodeLimit, edgesMax = edgeLimit) {
  const aliases = new Map<string, string>();
  const sources = new Map<string, MapNode>();
  const nodes: CapabilityNode[] = [];
  const edges: Array<CapabilityPaths["edges"][number]> = [];
  const unresolved: Array<CapabilityPaths["unresolved"][number]> = [];
  const queue: Array<{ node: MapNode; depth: number; from: string }> = [];
  let omittedEdges = 0;
  const include = (node: MapNode, depth: number): string | undefined => {
    const present = aliases.get(node.id);
    if (present) {return present;}
    if (nodes.length === nodesMax) {return undefined;}
    const id = `n${nodes.length + 1}`;
    aliases.set(node.id, id);
    sources.set(id, node);
    nodes.push({ id, type: node.type, file: node.file, line: node.line, label: pathLabel(node.title, node.type) || node.type });
    queue.push({ node, depth, from: id });
    return id;
  };
  const examples = seeds.map(({ node, selected }): CapabilityExample => {
    const id = include(node, 0);
    if (!id) {throw new Error("Too many matching examples. Narrow the filter and preview again.");}
    return { id, file: node.file, line: node.line, label: capabilityText(node.title) || node.type, selected };
  });
  for (const { node, depth, from } of queue) {
    const definitions = retrieval.unresolvedStep(node);
    if (definitions !== undefined) {
      unresolved.push({ node: from, reason: definitions ? "ambiguous-step" : "missing-step", count: definitions });
    }
    const calls = Object.values(node.callGaps ?? {}).reduce((count, gap) => count + gap, 0);
    if (calls) {unresolved.push({ node: from, reason: "unresolved-call", count: calls });}
    let omitted = 0;
    for (const dependency of retrieval.dependencies(node)) {
      const to = depth < maxEvidenceDepth && edges.length < edgesMax ? include(dependency, depth + 1) : undefined;
      if (to) {edges.push({ from, to });}
      else {omitted++;}
    }
    if (omitted) {
      omittedEdges += omitted;
      unresolved.push({ node: from, reason: "omitted-path", count: omitted });
    }
  }
  return { examples, sources, nodes, edges, unresolved, omittedEdges };
}

function portableAttempt(attempt: RuntimeAttempt): boolean {
  return [attempt.file, attempt.project, attempt.projectId, attempt.environment ?? ""].every(field => capabilityText(field) === field) &&
    attempt.locations.every(({ file }) => capabilityText(file) === file);
}

function validRunId(value: unknown): value is string {
  return nonEmptyText(value, 128) && capabilityText(value) === value;
}

function validRecordedAt(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && Number.isFinite(new Date(value).valueOf());
}

export function capabilityObservations(artifacts: readonly RunArtifact[], root: string, pin: CapabilityPin,
  examples: readonly Pick<CapabilityExample, "file" | "line">[], dates: CapabilityDates) {
  const selected = new Set(examples.map(caseKey));
  const observations: CapabilityObservation[] = [];
  let omittedObservations = 0;
  for (const artifact of artifacts) {
    const { impact, createdAt, id } = artifact;
    if (!impact?.runtime || artifact.state === "cancelled" || !samePath(impact.root, root) ||
        !sameImpactSource(impact.source, pin.source) || impact.branch !== pin.branch) {continue;}
    const { runtime } = impact;
    const validRun = validRunId(id) && validRecordedAt(createdAt);
    if (validRun && !withinCapabilityDates(createdAt, dates)) {continue;}
    for (const attempt of runtime.attempts) {
      if (!selected.has(caseKey(attempt))) {continue;}
      if (!validRun || observations.length === observationLimit || capabilityText(runtime.environment) !== runtime.environment || !portableAttempt(attempt)) {
        omittedObservations++;
      } else {
        observations.push({ runId: id, recordedAt: createdAt, environment: runtime.environment, incomplete: runtime.incomplete, attempt });
      }
    }
  }
  return { observations, omittedObservations };
}

function validPin(value: unknown): value is CapabilityPin {
  return record(value) && exact(value, ["scope", "rule", "story", "knowledgeVersion", "branch", "source"]) &&
    validKnowledgeScope(value["scope"]) && validSharedRule(value["rule"], value["scope"]) &&
    typeof value["story"] === "string" && value["story"] === criterionTag(value["rule"].criterion)?.key &&
    capabilityText(value["rule"].capability, 80) === value["rule"].capability && capabilityText(value["rule"].wording, 512) === value["rule"].wording &&
    typeof value["knowledgeVersion"] === "number" && Number.isSafeInteger(value["knowledgeVersion"]) && value["knowledgeVersion"] > 0 &&
    (value["branch"] === null || (nonEmptyText(value["branch"], 256) && capabilityText(value["branch"]) === value["branch"])) &&
    isImpactSource(value["source"]);
}

function validNode(value: unknown): value is CapabilityNode {
  if (!record(value) || !exact(value, ["id", "type", "file", "line", "label"])) {return false;}
  const { id, file, line, label } = value;
  const type = MAP_TYPES.find(type => type === value["type"]);
  return type !== undefined && typeof id === "string" && /^n[1-9]\d{0,4}$/u.test(id) &&
    typeof file === "string" && portablePath(file) && capabilityText(file) === file &&
    typeof line === "number" && Number.isSafeInteger(line) && line > 0 &&
    nonEmptyText(label, 400) && pathLabel(label, type) === label;
}

const count = (value: unknown): boolean => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

function validatedGaps(unresolved: readonly unknown[], index: ReadonlyMap<string, CapabilityNode>, omittedEdges: unknown): Set<string> | undefined {
  const keys = new Set<string>();
  const steps = new Set<string>();
  let omitted = 0;
  for (const entry of unresolved) {
    if (!record(entry) || !exact(entry, ["node", "reason", "count"])) {return undefined;}
    const { node, reason, count: total } = entry;
    if (typeof node !== "string" || typeof total !== "number" || !count(total)) {return undefined;}
    const source = index.get(node);
    if (!source) {return undefined;}
    if (reason === "missing-step" || reason === "ambiguous-step") {
      if (source.type !== "Step" || (reason === "missing-step" ? total !== 0 : total <= 1)) {return undefined;}
    } else if (reason === "omitted-path") {
      if (total < 1 || (source.type === "Step" && total !== 1)) {return undefined;}
      omitted += total;
    } else if (reason !== "unresolved-call" || total < 1 ||
        !["Step definition", "Hook", "Fixture", "Handler", "Method"].includes(source.type)) {return undefined;}
    const key = `${node}:${reason}`;
    if (keys.has(key) || (source.type === "Step" && steps.has(node))) {return undefined;}
    keys.add(key);
    if (source.type === "Step") {steps.add(node);}
  }
  return omitted === omittedEdges ? steps : undefined;
}

export function readCapabilitySnapshot(value: unknown): CapabilitySnapshot {
  const invalid = "Choose a complete, size-limited version 1 capability snapshot file.";
  if (!record(value) || !exact(value, ["schemaVersion", "kind", "pin", "filter", "dates", "examples", "nodes", "edges", "unresolved",
    "omittedEdges", "omittedObservations", "observations"])) {throw new Error(invalid);}
  const { schemaVersion, kind, pin, filter, dates, examples, nodes, edges, unresolved, omittedEdges, omittedObservations, observations } = value;
  if (schemaVersion !== 1 || kind !== "impact-capability" || !validPin(pin) || !validCapabilityDates(dates) ||
      typeof filter !== "string" || filter.length > capabilityFilterLimit || capabilityFilter(filter) !== filter ||
      !Array.isArray(examples) || examples.length > capabilityExampleLimit || !Array.isArray(nodes) || nodes.length > nodeLimit ||
      !nodes.every(validNode) || !Array.isArray(edges) || edges.length > edgeLimit || !Array.isArray(unresolved) || unresolved.length > nodeLimit * 2 ||
      !count(omittedEdges) || !count(omittedObservations) || !Array.isArray(observations) || observations.length > observationLimit) {
    throw new Error(invalid);
  }
  const index = new Map(nodes.map(node => [node.id, node]));
  const rows = new Set<string>();
  for (const example of examples) {
    if (!record(example) || !exact(example, ["id", "file", "line", "label", "selected"]) || typeof example["id"] !== "string" ||
        typeof example["selected"] !== "boolean") {throw new Error(invalid);}
    const node = index.get(example["id"]);
    if (!node || (node.type !== "Example" && node.type !== "Scenario") || node.file !== example["file"] || node.line !== example["line"] ||
        node.label !== example["label"] || !matchesCapability(node, filter) || rows.has(caseKey(node))) {throw new Error(invalid);}
    rows.add(caseKey(node));
  }
  const gaps = validatedGaps(unresolved, index, omittedEdges);
  if (index.size !== nodes.length || !gaps || !edges.every(edge => record(edge) && exact(edge, ["from", "to"]) &&
      typeof edge["from"] === "string" && typeof edge["to"] === "string" && index.has(edge["from"]) && index.has(edge["to"]))) {
    throw new Error(invalid);
  }
  const observed = new Set<string>();
  for (const observation of observations) {
    if (!record(observation) || !exact(observation, ["runId", "recordedAt", "environment", "incomplete", "attempt"]) ||
        !validRunId(observation["runId"]) || !validRecordedAt(observation["recordedAt"]) ||
        !withinCapabilityDates(observation["recordedAt"], dates) || !validTraceEnvironment(observation["environment"]) ||
        capabilityText(observation["environment"]) !== observation["environment"]) {throw new Error(invalid);}
    const equivalent = { environment: observation["environment"], incomplete: observation["incomplete"], attempts: [observation["attempt"]] };
    if (!validRuntimeObservations(equivalent, (file, line) => (rows.has(caseKey({ file, line })) ? Number.MAX_SAFE_INTEGER : 0)) ||
        !equivalent.attempts.every(portableAttempt)) {throw new Error(invalid);}
    const attempt = equivalent.attempts[0];
    if (!attempt) {throw new Error(invalid);}
    const key = `${observation["runId"]}\0${runtimeAttemptIdentity(attempt)}`;
    if (observed.has(key)) {throw new Error(invalid);}
    observed.add(key);
  }
  const graph = { schemaVersion: 2 as const, scope: "full" as const,
    nodes: nodes.map(({ label, ...node }) => ({ ...node, title: label })), edges };
  serializeGraph(graph);
  const retrieval = new FrameworkRetrieval(graph);
  const seeds = new Set(examples.map(({ id }: CapabilityExample) => id));
  const reached = new Set(graph.nodes.filter(node => seeds.has(node.id)));
  for (const node of reached) {
    const definitionCount = retrieval.forward.get(node.id)?.length ?? 0;
    if (node.type === "Step" && (definitionCount > 1 || (definitionCount === 0) !== gaps.has(node.id))) {throw new Error(invalid);}
    for (const dependency of retrieval.dependencies(node)) {reached.add(dependency);}
  }
  if (reached.size !== nodes.length) {throw new Error(invalid);}
  if (Buffer.byteLength(JSON.stringify(value)) + 1 > capabilityFileBytes) {throw new Error(invalid);}
  return value as unknown as CapabilitySnapshot;
}
