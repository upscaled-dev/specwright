import type { RunIntent, ExecutionCaseRef, ExecutionDefinition } from "./run-contracts";
import { normalizePath, type ScenarioRef } from "../traceability/scenario-ref";
import { sourceFileVersion } from "../traceability/file-version";
import { readExecutionGit } from "./execution-git";
import { sameCheckout, sourceLocation, type ExecutionSourceBinding, type ExecutionSourceEvidence } from "./execution-source";
import type { SourceSnapshot } from "../types";
import { scenarioTitleKey } from "./test-result-status";

export const SELECTED_CHECKOUT_CHANGED_MESSAGE =
  "The selected test's Git checkout has changed or could not be verified. Refresh Test Explorer and select the test again.";

function exactRefs(intent: RunIntent): readonly ExecutionCaseRef[] {
  return intent.targets.flatMap((target) => (target.kind === "scenario" ? [target.scenario]
    : target.kind === "scenarios" ? target.scenarios : []));
}

export function discoverySources(definitions: readonly ExecutionDefinition[]): ReadonlyMap<string, ExecutionDefinition> {
  return new Map(definitions.map((definition) => [sourceLocation(definition.source.path, definition.source.line), definition]));
}

function evidenceOf(source: ExecutionSourceEvidence): ExecutionSourceEvidence {
  const { caseIdentity, sourceBinding, sourceVersion } = source;
  return {
    ...(caseIdentity ? { caseIdentity } : {}),
    ...(sourceBinding ? { sourceBinding } : {}),
    ...(sourceVersion ? { sourceVersion } : {}),
  };
}

export function runSourceSnapshots(intent: RunIntent): readonly SourceSnapshot[] | undefined {
  const snapshots = new Map(intent.sourceSnapshots?.map((snapshot) => [`${normalizePath(snapshot.filePath)}\0${snapshot.version}`, snapshot]));
  let added = false;
  for (const { filePath, sourceVersion, sourceBinding, caseIdentity } of exactRefs(intent)) {
    if (!sourceVersion || (!sourceBinding && !caseIdentity)) {continue;}
    const key = `${normalizePath(filePath)}\0${sourceVersion}`;
    if (!snapshots.has(key)) {
      snapshots.set(key, { filePath, version: sourceVersion });
      added = true;
    }
  }
  return added ? [...snapshots.values()] : intent.sourceSnapshots;
}

/** Freeze the discovery metadata on concrete refs without changing their selection shape. */
export function bindRunIntent(intent: RunIntent, discovered: ReadonlyMap<string, ExecutionDefinition>): RunIntent {
  const byFile = new Map(intent.sourceSnapshots?.map((snapshot) => [normalizePath(snapshot.filePath), snapshot]));
  const bind = (ref: ExecutionCaseRef): ExecutionCaseRef => {
    if (ref.line <= 0 || ref.kind === "examplesBlock") {return ref;}
    const file = normalizePath(ref.filePath);
    const snapshot = byFile.get(file);
    const definition = discovered.get(sourceLocation(file, ref.line));
    const version = ref.sourceVersion ?? snapshot?.version;
    const binding = ref.sourceBinding ?? snapshot?.sourceBinding;
    const outline = ref.kind === "outline" ? ref.outlineName ?? ref.name : undefined;
    const matches = definition !== undefined &&
      scenarioTitleKey(ref.name, outline) === scenarioTitleKey(definition.name, definition.parameterized?.groupName) &&
      (version === undefined || version === definition.sourceVersion) &&
      (binding === undefined || (definition.sourceBinding !== undefined && sameCheckout(binding, definition.sourceBinding)));
    if (version === undefined && (!definition?.sourceVersion || definition.sourceVersion !== sourceFileVersion(file))) {return ref;}
    return {
      ...ref,
      ...(matches ? evidenceOf(definition) : {}),
      ...(version ? { sourceVersion: version } : {}),
      ...(binding ? { sourceBinding: binding } : {}),
    };
  };
  return { ...intent, targets: intent.targets.map((target) => (target.kind === "scenario"
    ? { ...target, scenario: bind(target.scenario) }
    : target.kind === "scenarios" ? { ...target, scenarios: target.scenarios.map(bind) } : target)) };
}

/** One run's location-only join, verified against the checkout at execution boundaries. */
export class RunSourceEvidence {
  private readonly byLocation = new Map<string, ExecutionSourceEvidence>();
  private readonly bound = new Map<string, ExecutionSourceBinding[]>();
  private readonly candidates = new Set<string>();
  private readonly checkouts = new Map<string, Pick<ExecutionSourceBinding, "repositoryId" | "revision">>();

  constructor(intent: RunIntent, discovered: ReadonlyMap<string, ExecutionDefinition>) {
    for (const [key, definition] of discovered) {
      this.byLocation.set(key, definition);
      if (definition.sourceBinding) {this.candidates.add(normalizePath(definition.source.path));}
    }
    const addBound = (file: string, binding: ExecutionSourceBinding): void => {
      const key = normalizePath(file);
      const list = this.bound.get(key) ?? [];
      if (!list.some((known) => sameCheckout(known, binding))) {list.push(binding);}
      this.bound.set(key, list);
      this.candidates.add(key);
    };
    for (const snapshot of intent.sourceSnapshots ?? []) {
      if (snapshot.sourceBinding) {addBound(snapshot.filePath, snapshot.sourceBinding);}
    }
    for (const ref of exactRefs(intent)) {
      if (ref.sourceBinding) {addBound(ref.filePath, ref.sourceBinding);}
      if (ref.line <= 0 || ref.kind === "examplesBlock" || !ref.sourceVersion) {continue;}
      const key = sourceLocation(ref.filePath, ref.line);
      const prior = this.byLocation.get(key);
      if (prior?.sourceVersion === ref.sourceVersion && !ref.sourceBinding) {continue;}
      const identity = prior?.sourceVersion === ref.sourceVersion ? prior?.caseIdentity : undefined;
      this.byLocation.set(key, {
        sourceVersion: ref.sourceVersion,
        ...(ref.sourceBinding ? { sourceBinding: ref.sourceBinding } : {}),
        ...(identity ? { caseIdentity: identity } : {}),
      });
    }
  }

  public async check(signal: AbortSignal, filePaths?: readonly string[], includeDiscovered = false): Promise<void> {
    const relevant = includeDiscovered ? this.candidates : this.bound;
    const files = filePaths ? [...new Set(filePaths.map(normalizePath))].filter((file) => relevant.has(file))
      : [...relevant.keys()];
    const { checkouts: current } = await readExecutionGit(files, signal, "checkout");
    signal.throwIfAborted();
    for (const file of files) {
      const binding = current.get(file);
      if (binding) {this.checkouts.set(file, binding);}
      else {this.checkouts.delete(file);}
    }
    if (files.some((file) => !this.isCurrent(file))) {throw new Error(SELECTED_CHECKOUT_CHANGED_MESSAGE);}
  }

  public async verifySelection(intent: RunIntent, signal: AbortSignal): Promise<void> {
    if (!this.hasBindings()) {return;}
    const exactOnly = intent.targets.every((target) => target.kind === "scenario" || target.kind === "scenarios");
    const files = exactOnly ? [...this.bound.keys(), ...exactRefs(intent).map(({ filePath }) => filePath)] : undefined;
    await this.check(signal, files, true);
  }

  public verifyResults(signal: AbortSignal, files: readonly string[]): Promise<void> {
    return this.check(signal, [...this.bound.keys(), ...files], true);
  }

  public isCurrent(file: string): boolean {
    const path = normalizePath(file);
    const binding = this.checkouts.get(path);
    return !this.bound.get(path)?.some((expected) => !binding || !sameCheckout(expected, binding));
  }

  public at(ref: ScenarioRef, current: ReadonlyMap<string, ExecutionDefinition>): ExecutionSourceEvidence | undefined {
    const { filePath: file, line, name, outlineName } = ref;
    if (line <= 0) {return undefined;}
    const path = normalizePath(file);
    if (!this.isCurrent(path)) {return undefined;}
    const key = sourceLocation(path, line);
    const definition = current.get(key);
    if (definition && scenarioTitleKey(definition.name, definition.parameterized?.groupName) !== scenarioTitleKey(name, outlineName)) {
      return undefined;
    }
    const evidence = this.byLocation.get(key);
    if (!evidence?.sourceVersion || sourceFileVersion(path) !== evidence.sourceVersion) {return undefined;}
    if (evidence.sourceBinding) {
      const checkout = this.checkouts.get(path);
      if (!checkout || !sameCheckout(evidence.sourceBinding, checkout)) {return undefined;}
    }
    const known = definition?.caseIdentity;
    const identity = evidence.caseIdentity;
    return evidenceOf({ ...evidence, caseIdentity: known && identity?.id === known.id && identity.example === known.example ? identity : undefined });
  }

  public hasBoundSelection(): boolean {return this.bound.size > 0;}
  public hasBindings(): boolean {return this.candidates.size > 0;}
}
