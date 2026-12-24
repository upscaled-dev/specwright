import * as path from "node:path";
import { scenarioTitleKey } from "./test-result-status";
import {
  isAbsolutePathKey,
  normalizePathKey,
  type ScenarioResult,
  type ScenarioStatus,
} from "../utils/playwright-json-parser";

/** Several tree placements can name one source. Two distinct source lines make a title ambiguous. */
export class ScenarioSources {
  private readonly titles = new Map<string, string | undefined>();
  private readonly owners = new Map<string, string>();

  constructor(private readonly cwd?: string) {}

  private file(filePath: string): string {
    const file = normalizePathKey(filePath);
    return this.cwd && !isAbsolutePathKey(file) ? path.posix.join(this.cwd, file) : file;
  }

  public add(filePath: string, line: number, name: string, substitutedName?: string, outlineName?: string): string {
    const file = this.file(filePath);
    const source = `${file}:${line}`;
    this.owners.set(source, scenarioTitleKey(name, outlineName));
    for (const title of [name, substitutedName]) {
      if (!title) {continue;}
      for (const key of [`${file}::${title}`, `::${title}`]) {
        if (!this.titles.has(key)) {this.titles.set(key, source);}
        else if (this.titles.get(key) !== source) {this.titles.set(key, undefined);}
      }
    }
    return source;
  }

  public location(filePath: string, line: number | undefined, name: string): string | undefined {
    const file = normalizePathKey(filePath);
    const feature = file.replace(/(\.feature)\.spec\.[jt]s$/, "$1");
    if (line && feature === file) {return `${this.file(file)}:${line}`;}
    // A generated line is a spec location, never a feature line. Only bare reporter labels
    // can use a title without a source. A foreign setup spec cannot claim the selected item.
    const resolved = feature === file ? file : feature.replace(/(^|\/)\.features-gen\//, "$1");
    const key = /[./]/.test(resolved) ? this.file(resolved) : "";
    return this.titles.get(`${key}::${name}`);
  }

  public matches(source: string, identity: string): boolean {
    const owner = this.owners.get(source);
    return owner === undefined || owner === identity;
  }
}

interface Evidence {
  readonly status: ScenarioStatus;
  readonly detail?: ScenarioResult;
}

/** Resolve line-less titles once and keep the verdict and its diagnostics together. */
export function indexScenarioEvidence(
  sources: ScenarioSources,
  statuses: Record<string, ScenarioStatus>,
  details: readonly ScenarioResult[] = []
): Map<string, Evidence> {
  const evidence = new Map<string, Evidence>();
  const detailed = new Set<string>();
  for (const detail of details) {
    const source = sources.location(detail.featurePath, detail.lineNumber, detail.scenarioName);
    if (!source) {continue;}
    // A bare status alias may not revive a report whose source identity conflicts.
    detailed.add(source);
    if (!sources.matches(source, scenarioTitleKey(detail.scenarioName, detail.outlineName))) {continue;}
    const prior = evidence.get(source);
    if (prior?.status === "failed" || (prior?.status === "skipped" && detail.status === "passed")) {continue;}
    evidence.set(source, { status: detail.status, detail });
  }
  for (const [key, status] of Object.entries(statuses)) {
    const [location, identity] = key.split("\0");
    if (!location) {continue;}
    const separator = location.indexOf("::");
    const colon = location.lastIndexOf(":");
    const source = separator < 0
      ? sources.location(location.slice(0, colon), Number(location.slice(colon + 1)), "")
      : sources.location(location.slice(0, separator), undefined, location.slice(separator + 2));
    if (!source || detailed.has(source) || (identity && !sources.matches(source, identity))) {continue;}
    if (separator < 0 || !evidence.has(source)) {evidence.set(source, { status });}
  }
  return evidence;
}
