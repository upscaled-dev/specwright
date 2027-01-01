import { parse } from "@babel/parser";
import type { ClassDeclaration, ImportDeclaration, Node } from "@babel/types";
import { isScenario } from "../framework-map/browser";
import { frameworkSourceRegions } from "../framework-map/calls";
import { stepDefinitionNode, stepDefinitionTitle } from "../framework-map/graph";
import { syntax, type NamedHandler } from "../framework-map/handlers";
import { fixtureLabel, frameworkMapLabel } from "../framework-map/presentation";
import type { MapNode } from "../webview/framework-map-protocol";

export interface SourceChange {
  file: string;
  before: string | null;
  after: string | null;
  /** The type or extension is unsupported, so before and after hold Git object IDs, not source text. */
  unread?: true | undefined;
}

export const isSourceFile = (file: string) => /\.(?:[cm]?[jt]s)$/i.test(file);

interface Region {
  key: string;
  node: Node;
  site: MapNode;
  ambiguous?: boolean;
  alternateTitles?: readonly string[];
  registration?: { tags?: string | undefined; defaultTags?: string | undefined };
  handlerKey?: number;
  member?: { name: string; declaration: ClassDeclaration };
}

type ChangedHandler = {
  id: string;
  name: string;
  file: string;
  line: number;
};

type SourceRange = { start: number; end: number };

function sourceRanges(...nodes: Node[]): SourceRange[] {
  return nodes.flatMap(({ loc }) => (loc ? [{ start: loc.start.line, end: loc.end.line }] : []));
}

const parserMetadata = new Set(["start", "end", "loc", "extra"]);
const warningMessages = {
  "file-removed": (file: string) => `Source file ${file} was removed. The after graph may omit its former callers.`,
  "unsupported-file": (file: string) => `Source changes in ${file} use an unsupported file type.`,
  "parse-before": (file: string) => `Could not parse the before source for ${file}.`,
  "parse-after": (file: string) => `Could not parse the after source for ${file}.`,
  "code-removed": (file: string) => `Code was removed from ${file}. The after graph may omit its former callers.`,
  "registration-tags-changed": (file: string) => `Registration tags changed in ${file}. The after graph may omit former callers.`,
  "ambiguous-node": (file: string) => `Changed source in ${file} could not be attributed to a unique graph node.`,
  "unmapped-source": (file: string) => `Some changed source in ${file} could not be mapped to the after graph.`,
  "used-through-this": (file: string) => `A changed method in ${file} is also used through this in its class. Callers of the methods using it may be missing.`,
  "path-basis": (file: string) => `No changed path matches the map, but ${file} overlaps a mapped path. Use paths relative to the same folder.`,
  "comparison-failed": (file: string) => `Could not compare the source structure for ${file}.`,
};
type SourceWarningRule = keyof typeof warningMessages;
export const sourceWarningRules = Object.keys(warningMessages) as readonly SourceWarningRule[];

function sourceWarning(rule: SourceWarningRule, file: string) {
  return { rule, file, message: warningMessages[rule](file) };
}

function sourceView(
  file: string,
  text: string | null,
  classes: Map<number | undefined, Map<string, number>>,
  handlerIds: Map<string, number>,
  exportedHandlerFilter: ((site: MapNode) => boolean) | ReadonlySet<string>,
  localMethodFilter: ((site: MapNode) => boolean) | ReadonlySet<string>,
  hookFilter: ((id: string) => MapNode | undefined) | ReadonlySet<string>,
) {
  const { program, methods, steps, declarations, exportedHandlers, hooks, fixtures } = frameworkSourceRegions(file, text ?? "", parse, exportedHandlerFilter, hookFilter);
  const regions = new Map<Node, string>();
  const byKey = new Map<string, Region[]>();
  const handlers = new Map<number, { node: Node; name: string; line: number; verified: boolean }>();
  const localMethods = new Set<string>();
  const add = (region: Region): void => {
    regions.set(region.node, region.key);
    const group = byKey.get(region.key);
    if (group) {group.push(region);}
    else {byKey.set(region.key, [region]);}
  };
  const handlerId = (name: string): number => {
    const id = handlerIds.get(name) ?? handlerIds.size;
    handlerIds.set(name, id);
    return id;
  };
  const addMethod = ({ name, className, declaration, method, site }: typeof methods[number], handler?: number): void => {
    // A class name can be large and is shared by every method it declares.
    let scope = classes.get(handler);
    if (!scope) {classes.set(handler, scope = new Map());}
    const classId = scope.get(className) ?? scope.size;
    scope.set(className, classId);
    const key = JSON.stringify(["method", handler, classId, name]);
    if (handler !== undefined) {
      const selected = typeof localMethodFilter === "function" ? localMethodFilter(site) : localMethodFilter.has(key);
      if (!selected) {return;}
      localMethods.add(key);
    }
    add({ key, node: method, site, member: { name, declaration } });
  };
  for (const method of methods) {addMethod(method);}
  for (const { handler, site, methods } of exportedHandlers) {
    add({ key: JSON.stringify(["exported-handler", handler.name]), node: handler.declaration, site });
    const id = handlerId(handler.name);
    for (const method of methods) {addMethod(method, id);}
  }
  function registerHandler(handler?: NamedHandler): { handlerKey: number } | undefined {
    if (!handler) {return undefined;}
    const { name, declaration, line, verified } = handler;
    const handlerKey = handlerId(name);
    if (!handlers.has(handlerKey)) {
      regions.set(declaration, `handler:${handlerKey}`);
      handlers.set(handlerKey, { node: declaration, name, line, verified });
    }
    return { handlerKey };
  }
  const occurrences = new Map<string, number>();
  function regionKey(type: "hook" | "fixture", name: string) {
    const identity = JSON.stringify([type, name]);
    const ordinal = occurrences.get(identity) ?? 0;
    occurrences.set(identity, ordinal + 1);
    return JSON.stringify([type, name, ordinal]);
  }
  for (const { node, site, callee, namedHandler, tags, defaultTags } of hooks) {
    add({ key: regionKey("hook", callee), node, site, registration: { tags, defaultTags }, ...registerHandler(namedHandler) });
  }
  for (const { property, node: site, name, namedHandler } of fixtures) {
    add({ key: regionKey("fixture", name), node: property, site,
      alternateTitles: [fixtureLabel(name, true), fixtureLabel(name, false, true), fixtureLabel(name, true, true)],
      ...registerHandler(namedHandler) });
  }
  for (const { call, definition, namedHandler, uniqueAtLine } of steps) {
    const { keyword, pattern, isRegex, flags } = definition;
    const site = stepDefinitionNode(file, definition.line + 1, keyword, isRegex ? "step definition" : pattern);
    const genericTitle = isRegex ? site.title : stepDefinitionTitle(keyword, "step definition");
    add({
      key: JSON.stringify(["definition", keyword, pattern, isRegex, flags]), node: call,
      site,
      ambiguous: !uniqueAtLine, alternateTitles: [genericTitle], registration: definition,
      ...registerHandler(namedHandler),
    });
  }
  return { program, regions, byKey, handlers, declarations, localMethods, hookCallees: new Set(hooks.map(hook => hook.callee)),
    exportedNames: new Set(exportedHandlers.map(({ handler }) => handler.name)) };
}

function isTypeImport(item: Node): boolean {
  return (item.type === "ImportSpecifier" || item.type === "ImportDeclaration") && (item.importKind === "type"
    || (item.type === "ImportDeclaration" && item.specifiers.length > 0 && item.specifiers.every(isTypeImport)));
}

// Imports that bind names can be sorted freely between side-effect imports, whose order matters.
function importRuns(imports: readonly ImportDeclaration[], print: (item: Node) => string): string[][] {
  const runs: string[][] = [];
  let run: string[] = [];
  for (const item of imports) {
    if (isTypeImport(item)) {continue;}
    if (item.specifiers.length) {run.push(print(item)); continue;}
    runs.push(run.sort(), [print(item)]);
    run = [];
  }
  return [...runs, run.sort()];
}

// Shared regions leave identity markers in the surrounding syntax. An inserted or
// deleted standalone region is compared on its own, without changing its parent.
// Regions in a module or class body are compared without regard to order.
function fingerprint(root: Node, regions: ReadonlyMap<Node, string>, shared: ReadonlySet<string>): string {
  const print = (item: Node) => fingerprint(item, regions, shared);
  return JSON.stringify(root, function (this: Node, key, value: unknown) {
    if (parserMetadata.has(key)) {return undefined;}
    if (Array.isArray(value)) {
      const items: Node[] = value.filter((item: Node | null) => {
        if (item === null || item === root) {return true;}
        if (item.type === "EmptyStatement") {return false;}
        const standalone = item.type === "ExpressionStatement" ? item.expression
          : item.type === "ClassMethod" || item.type === "ObjectMethod" || item.type === "ObjectProperty" ? item : undefined;
        const region = standalone && regions.get(standalone);
        return !region || shared.has(region);
      });
      if (this.type === "ImportDeclaration") {return items.filter((item) => !isTypeImport(item)).map(print).sort();}
      if (this.type !== "Program" && this.type !== "ClassBody") {return items;}
      const markers: string[] = [];
      const imports: ImportDeclaration[] = [];
      const ordered: Node[] = [];
      for (const item of items) {
        const marker = regions.get(item.type === "ExpressionStatement" ? item.expression : item);
        if (marker) {markers.push(marker);}
        else if (item.type === "ImportDeclaration") {imports.push(item);}
        else {ordered.push(item);}
      }
      return [markers.sort(), importRuns(imports, print), ordered];
    }
    const region = value === root ? undefined : regions.get(value as Node);
    return region ? { region } : value;
  });
}

function parseView(...args: Parameters<typeof sourceView>) {
  try {return sourceView(...args);}
  catch {return undefined;}
}

function sameTags(before: Region | undefined, after: Region): boolean {
  return before?.registration?.tags === after.registration?.tags
    && before?.registration?.defaultTags === after.registration?.defaultTags;
}

function graphSiteMatches(known: MapNode | undefined, site: MapNode, alternateTitles?: readonly string[]): boolean {
  return known?.file === site.file && known.line === site.line
    && (known.type === site.type || (site.type === "Handler" && known.type === "Method"))
    && (known.title === site.title || alternateTitles?.includes(known.title) === true);
}

function usedThroughThis({ node: method, member }: Region): boolean {
  if (!member) {return false;}
  // A nested function, object method or class has its own this. A static member's this is the class.
  const sharesInstance = (item: Node) => item === member.declaration || (item !== method
    && !/^(?:Function|Class)(?:Declaration|Expression)$|^(?:ObjectMethod|StaticBlock)$/.test(item.type)
    && !("static" in item && item.static));
  for (const node of syntax(member.declaration, sharesInstance)) {
    if ((node.type === "MemberExpression" || node.type === "OptionalMemberExpression") && node.object.type === "ThisExpression"
      && !node.computed && node.property.type === "Identifier" && node.property.name === member.name) {return true;}
  }
  return false;
}

// Files that merely share a name do not count. The changed code must match nodes of the overlapping map path.
function overlapsMap(change: SourceChange, graphNodes: ReadonlyMap<string, MapNode>, mappedFiles: ReadonlySet<string>): boolean {
  for (const mapped of mappedFiles) {
    if (!change.file.endsWith(`/${mapped}`) && !mapped.endsWith(`/${change.file}`)) {continue;}
    if (/\.feature$/i.test(mapped)) {return true;}
    try {
      if (compareFile({ ...change, file: mapped }, graphNodes).ids.length) {return true;}
    } catch {
      // The change already has a warning for the failed comparison.
    }
  }
  return false;
}

function compareFile(change: SourceChange, graphNodes: ReadonlyMap<string, MapNode>) {
  const { file } = change;
  const ids: string[] = [];
  const ranges = new Map<string, SourceRange[]>();
  const warnings: ReturnType<typeof sourceWarning>[] = [];
  const warn = (rule: SourceWarningRule) => warnings.push(sourceWarning(rule, file));
  const handlers: ChangedHandler[] = [];
  const classes = new Map<number | undefined, Map<string, number>>();
  const handlerIds = new Map<string, number>();
  const matchesGraph = (site: MapNode) => graphSiteMatches(graphNodes.get(site.id), site);
  const after = parseView(file, change.after, classes, handlerIds, matchesGraph, matchesGraph,
    (id) => graphNodes.get(id));
  const before = parseView(file, change.before, classes, handlerIds, after?.exportedNames ?? new Set(), after?.localMethods ?? new Set(),
    after?.hookCallees ?? new Set());
  if (!before || !after) {
    if (!before) {warn("parse-before");}
    if (!after) {warn("parse-after");}
    return { ids, warnings, handlers, ranges };
  }

  const keys = new Set([...before.byKey.keys(), ...after.byKey.keys()]);
  const shared = new Set([...before.byKey.keys()].filter((key) => after.byKey.has(key)));
  const sameSyntax = (previous: Node, current: Node): boolean =>
    fingerprint(previous, before.regions, shared) === fingerprint(current, after.regions, shared);
  const changedHandlers = new Set<number>();
  const unmasked = new Map<Node, string>();
  for (const [key, handler] of after.handlers) {
    const previous = before.declarations.get(handler.name);
    if (previous) {before.regions.set(previous.declaration, `handler:${key}`);}
    // A file-local registration uses the complete callback body as its source evidence.
    if (!previous || fingerprint(previous.declaration, unmasked, shared) !== fingerprint(handler.node, unmasked, shared)) {
      changedHandlers.add(key);
    }
  }
  let removed = false;
  let ambiguous = false;
  let changedTags = false;
  let indirect = false;
  let unmapped = !sameSyntax(before.program, after.program);
  for (const key of keys) {
    const previous = before.byKey.get(key) ?? [];
    const current = after.byKey.get(key) ?? [];
    const handlerChanged = current.some(({ handlerKey }) => handlerKey !== undefined && changedHandlers.has(handlerKey));
    if (!handlerChanged && previous.length === current.length && previous.every((region, i) => {
      const match = current[i];
      return match && sameTags(region, match) && sameSyntax(region.node, match.node);
    })) {continue;}

    if (previous.length > current.length) {removed = true;}
    const match = current[0];
    if (!match) {continue;}
    const handler = match.handlerKey === undefined ? undefined : after.handlers.get(match.handlerKey);
    if (handler && !handler.verified) {unmapped = true; continue;}
    if (previous.length > 1 || current.length > 1 || match.ambiguous) {ambiguous = true; continue;}
    if (previous.length === 1 && !sameTags(previous[0], match)) {changedTags = true;}
    const { site, alternateTitles } = match;
    if (graphSiteMatches(graphNodes.get(site.id), site, alternateTitles)) {
      ids.push(site.id);
      ranges.set(site.id, sourceRanges(match.node, ...(handler && handlerChanged ? [handler.node] : [])));
      if (usedThroughThis(match)) {indirect = true;}
      if (handler && handlerChanged) {
        handlers.push({ id: site.id, name: frameworkMapLabel(handler.name), file, line: handler.line });
      }
    } else {unmapped = true;}
  }

  if (removed) {warn("code-removed");}
  if (changedTags) {warn("registration-tags-changed");}
  if (ambiguous) {warn("ambiguous-node");}
  if (unmapped) {warn("unmapped-source");}
  if (indirect) {warn("used-through-this");}
  return { ids, warnings, handlers, ranges };
}

export function inspectSourceChanges(graphNodes: ReadonlyMap<string, MapNode>, changes: readonly SourceChange[]) {
  const ids = new Set<string>();
  const warnings: ReturnType<typeof sourceWarning>[] = [];
  const changedFiles = new Set<string>();
  const unresolvedFiles = new Set<string>();
  const handlers: ChangedHandler[] = [];
  const ranges = new Map<string, SourceRange[]>();
  for (const change of changes) {
    const { file, before, after, unread } = change;
    if (before === after && !unread) {continue;}
    changedFiles.add(file);
    const warn = (...entries: typeof warnings) => {
      if (!entries.length) {return;}
      warnings.push(...entries);
      unresolvedFiles.add(file);
    };
    if (after === null) {
      warn(sourceWarning("file-removed", file));
      continue;
    }
    const cases = /\.feature$/i.test(file) ? [...graphNodes.values()].filter((node) => node.file === file && isScenario(node)) : [];
    if (cases.length) {
      for (const { id } of cases) {
        ids.add(id);
        ranges.set(id, [{ start: 1, end: Infinity }]);
      }
      continue;
    }
    if (unread || !isSourceFile(file)) {
      warn(sourceWarning("unsupported-file", file));
      continue;
    }
    try {
      const compared = compareFile(change, graphNodes);
      for (const id of compared.ids) {ids.add(id);}
      for (const [id, range] of compared.ranges) {ranges.set(id, range);}
      warn(...compared.warnings);
      for (const handler of compared.handlers) {handlers.push(handler);}
    } catch {
      warn(sourceWarning("comparison-failed", file));
    }
  }
  const mappedFiles = new Set(Array.from(graphNodes.values(), ({ file }) => file));
  if (![...changedFiles].some((file) => mappedFiles.has(file))) {
    const mismatch = changes.find((change) => changedFiles.has(change.file) && overlapsMap(change, graphNodes, mappedFiles));
    if (mismatch) {
      warnings.push(sourceWarning("path-basis", mismatch.file));
      unresolvedFiles.add(mismatch.file);
    }
  }
  handlers.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  warnings.sort((a, b) => (a.message < b.message ? -1 : a.message > b.message ? 1 : 0));
  return {
    diff: {
      ids: [...ids].sort(), warnings: warnings.map(({ message }) => message), unresolvedChangedFiles: unresolvedFiles.size,
      ...(handlers.length ? { handlers } : {}),
    },
    warningEvidence: { emitted: warnings, changedFiles }, ranges,
  };
}

export function changedNodes(graphNodes: ReadonlyMap<string, MapNode>, changes: readonly SourceChange[]) {
  return inspectSourceChanges(graphNodes, changes).diff;
}
