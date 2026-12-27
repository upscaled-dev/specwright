import { posix } from "node:path";
import { parse } from "@babel/parser";
import type { Program, Statement } from "@babel/types";
import { parseProgram, relativeModuleCandidates, relativeModulePath } from "../framework-map/calls";
import { syntax } from "../framework-map/handlers";
import type { SourceChange } from "./changes";

type SkipReason = "unsupported" | "unparsed";
type UnresolvedReason = SkipReason | "missing" | "ambiguous" | "dynamic";
type Resolution = SourceModule | "unsupported" | "missing" | "ambiguous";
type Edge = { line: number; count: number };
type UnresolvedCounts = Partial<Record<UnresolvedReason, number>>;

interface SourceModule {
  file: string;
  text: string;
  skipped: SkipReason | undefined;
  dependencies: Map<SourceModule, Edge>;
  dependents: SourceModule[];
  unresolved: UnresolvedCounts;
}

function byPath(a: { file: string }, b: { file: string }): number {
  return a.file < b.file ? -1 : a.file > b.file ? 1 : 0;
}

function valueModuleDeclaration(statement: Statement) {
  switch (statement.type) {
    case "ImportDeclaration":
      if (statement.importKind !== "type" && (!statement.specifiers.length || statement.specifiers.some(
        (specifier) => specifier.type !== "ImportSpecifier" || specifier.importKind !== "type",
      ))) {return statement;}
      return undefined;
    case "ExportNamedDeclaration":
      if (statement.exportKind !== "type" && (!statement.specifiers.length || statement.specifiers.some(
        (specifier) => specifier.type !== "ExportSpecifier" || specifier.exportKind !== "type",
      ))) {return statement;}
      return undefined;
    case "ExportAllDeclaration":
      return statement.exportKind === "type" ? undefined : statement;
    default:
      return undefined;
  }
}

function resolve(source: string, from: string, modules: ReadonlyMap<string, SourceModule>, names: ReadonlySet<string>): Resolution {
  if (/[%\\:\x00-\x1f]/.test(source)) {return "unsupported";}
  const base = relativeModulePath(source, from);
  if (base === undefined) {return "unsupported";}
  const directory = /(?:\/|\/\.{1,2})$/.test(source);
  const start = base.lastIndexOf("/") + 1;
  const name = base.slice(start);
  const candidates = relativeModuleCandidates(name, directory);
  const exact = !directory && names.has(name) ? modules.get(base) : undefined;
  // A supplied non-script file can make an extensionless path uncertain.
  if (exact?.skipped === "unsupported" && !candidates.includes(name)) {candidates.push(name);}
  const prefix = base.slice(0, start);
  let match: SourceModule | undefined;
  for (const candidate of candidates) {
    // Avoid building full paths for candidates with no matching filename in the snapshot.
    if (!names.has(posix.basename(candidate))) {continue;}
    const target = modules.get(`${prefix}${candidate}`);
    if (!target) {continue;}
    if (match) {return "ambiguous";}
    match = target;
  }
  return match ?? "missing";
}

function components(modules: readonly SourceModule[]): SourceModule[][] {
  // Kosaraju's two passes visit at most 50 files in either recursion.
  const seen = new Set<SourceModule>();
  const finished: SourceModule[] = [];
  function finish(module: SourceModule): void {
    if (seen.has(module)) {return;}
    seen.add(module);
    for (const target of module.dependencies.keys()) {finish(target);}
    finished.push(module);
  }
  modules.forEach(finish);
  seen.clear();
  function collect(module: SourceModule, group: SourceModule[]): void {
    if (seen.has(module)) {return;}
    seen.add(module);
    group.push(module);
    for (const from of module.dependents) {collect(from, group);}
  }
  const groups = new Map<SourceModule, SourceModule[]>();
  for (const module of finished.reverse()) {
    if (seen.has(module)) {continue;}
    const group: SourceModule[] = [];
    collect(module, group);
    if (group.length === 1 && !module.dependencies.has(module)) {continue;}
    const [first] = group.sort(byPath);
    if (first) {groups.set(first, group);}
  }
  return modules.flatMap((module) => {
    const group = groups.get(module);
    return group ? [group] : [];
  });
}

function addUnresolved(counts: UnresolvedCounts, reason: UnresolvedReason, count = 1): void {
  counts[reason] = (counts[reason] ?? 0) + count;
}

function reviewSide(changes: readonly SourceChange[], side: "before" | "after") {
  const sources = changes.flatMap((change): SourceModule[] => {
    const text = change[side];
    if (text === null) {return [];}
    const { file, unread } = change;
    const supported = !unread && /\.[cm]?[jt]s$/.test(file) && !/\.d\.[cm]?ts$/.test(file);
    return [{ file, text, skipped: supported ? undefined : "unsupported", dependencies: new Map(), dependents: [], unresolved: {} }];
  });
  const modules = new Map(sources.map((module) => [module.file, module]));
  const names = new Set(sources.map(({ file }) => posix.basename(file)));
  for (const module of sources) {
    if (module.skipped) {continue;}
    const { file, text, dependencies, unresolved } = module;
    let program: Program;
    try {program = parseProgram(text, parse);}
    catch {module.skipped = "unparsed"; continue;}
    const resolutions = new Map<string, Resolution>();
    for (const statement of program.body) {
      const declaration = valueModuleDeclaration(statement);
      if (!declaration?.source || !declaration.loc) {continue;}
      if (declaration.attributes?.length || declaration.assertions?.length) {
        addUnresolved(unresolved, "unsupported");
        continue;
      }
      const source = declaration.source.value;
      const { line } = declaration.loc.start;
      let to = resolutions.get(source);
      if (to === undefined) {
        to = resolve(source, file, modules, names);
        resolutions.set(source, to);
      }
      if (typeof to === "string") {addUnresolved(unresolved, to); continue;}
      const edge = dependencies.get(to);
      if (edge) {edge.count++;}
      else {dependencies.set(to, { line, count: 1 });}
    }
    for (const node of syntax(program, () => true)) {
      if (node.type === "ImportExpression" || (node.type === "CallExpression" && node.callee.type === "Import")) {
        addUnresolved(unresolved, "dynamic");
      }
    }
  }

  // Keep only edges whose endpoints both parsed, even if the target was inspected later.
  for (const module of sources) {
    for (const [target, { count }] of module.dependencies) {
      if (target.skipped) {
        addUnresolved(module.unresolved, target.skipped, count);
        module.dependencies.delete(target);
      } else {
        target.dependents.push(module);
      }
    }
  }

  return {
    scope: "supplied-source-pairs",
    components: components(sources).map((group) => ({
      files: group.map(({ file }) => file),
      edges: group.flatMap(({ dependencies }, from) => group.flatMap((target, to) => {
        const edge = dependencies.get(target);
        return edge ? [{ from, to, line: edge.line }] : [];
      })),
    })),
    unresolved: sources.flatMap(({ file, unresolved }) => (Object.keys(unresolved).length ? [{ file, counts: unresolved }] : [])),
    skipped: sources.flatMap(({ file, skipped }) => (skipped ? [{ file, reason: skipped }] : [])),
  };
}

export function reviewImports(changes: readonly SourceChange[]) {
  const ordered = [...changes].sort(byPath);
  const before = reviewSide(ordered, "before");
  return { before, after: ordered.every((change) => change.before === change.after) ? before : reviewSide(ordered, "after") };
}
