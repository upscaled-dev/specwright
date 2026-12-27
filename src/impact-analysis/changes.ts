import { parse } from "@babel/parser";
import type { Node } from "@babel/types";
import { frameworkSourceRegions } from "../framework-map/calls";
import type { StepRegistration } from "../framework-map/matching";
import { frameworkMapLabel } from "../framework-map/presentation";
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
  genericTitle?: string;
  registration?: StepRegistration;
  handlerKey?: number;
}

type ChangedHandler = {
  id: string;
  name: string;
  file: string;
  line: number;
};

const parserMetadata = new Set(["start", "end", "loc", "extra"]);
const warningMessages = {
  "file-removed": (file: string) => `Source file ${file} was removed. The after graph may omit its former callers.`,
  "unsupported-file": (file: string) => `Source changes in ${file} use an unsupported file type.`,
  "parse-before": (file: string) => `Could not parse the before source for ${file}.`,
  "parse-after": (file: string) => `Could not parse the after source for ${file}.`,
  "code-removed": (file: string) => `Code was removed from ${file}. The after graph may omit its former callers.`,
  "registration-tags-changed": (file: string) => `Step registration tags changed in ${file}. The after graph may omit former callers.`,
  "ambiguous-node": (file: string) => `Changed source in ${file} could not be attributed to a unique graph node.`,
  "unmapped-source": (file: string) => `Some changed source in ${file} could not be mapped to the after graph.`,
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
) {
  const { program, methods, steps, declarations, exportedHandlers } = frameworkSourceRegions(file, text ?? "", parse, exportedHandlerFilter);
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
  const addMethod = ({ name, className, method, site }: typeof methods[number], handler?: number): void => {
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
    add({ key, node: method, site });
  };
  for (const method of methods) {addMethod(method);}
  for (const { handler, site, methods } of exportedHandlers) {
    add({ key: JSON.stringify(["exported-handler", handler.name]), node: handler.declaration, site });
    const id = handlerId(handler.name);
    for (const method of methods) {addMethod(method, id);}
  }
  for (const { call, definition, namedHandler, uniqueAtLine } of steps) {
    const { keyword, pattern, isRegex, flags } = definition;
    const line = definition.line + 1;
    const genericTitle = frameworkMapLabel(`${keyword} step definition`);
    const title = isRegex ? genericTitle : frameworkMapLabel(`${keyword} ${pattern}`) || "Step definition";
    let handlerKey: number | undefined;
    if (namedHandler) {
      const { name, declaration, line: handlerLine, verified } = namedHandler;
      handlerKey = handlerId(name);
      if (!handlers.has(handlerKey)) {
        regions.set(declaration, `handler:${handlerKey}`);
        handlers.set(handlerKey, { node: declaration, name, line: handlerLine, verified });
      }
    }
    add({
      key: JSON.stringify(["definition", keyword, pattern, isRegex, flags]), node: call,
      site: { id: `definition:${file}:${line}`, type: "Step definition", title, file, line },
      ambiguous: !uniqueAtLine, genericTitle, registration: definition,
      ...(handlerKey === undefined ? {} : { handlerKey }),
    });
  }
  return { program, regions, byKey, handlers, declarations, localMethods,
    exportedNames: new Set(exportedHandlers.map(({ handler }) => handler.name)) };
}

// Shared regions leave identity markers in the surrounding syntax. An inserted or
// deleted standalone region is compared on its own, without changing its parent.
function fingerprint(root: Node, regions: ReadonlyMap<Node, string>, shared: ReadonlySet<string>): string {
  return JSON.stringify(root, (key, value: unknown) => {
    if (parserMetadata.has(key)) {return undefined;}
    if (Array.isArray(value)) {
      return value.filter((item: Node | null) => {
        if (item === null || item === root) {return true;}
        if (item.type === "EmptyStatement") {return false;}
        const standalone = item.type === "ExpressionStatement" ? item.expression
          : item.type === "ClassMethod" ? item : undefined;
        const region = standalone && regions.get(standalone);
        return !region || shared.has(region);
      });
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

function graphSiteMatches(known: MapNode | undefined, site: MapNode, genericTitle?: string): boolean {
  return known?.file === site.file && known.line === site.line
    && (known.type === site.type || (site.type === "Handler" && known.type === "Method"))
    && (known.title === site.title || known.title === genericTitle);
}

function compareFile(change: SourceChange, graphNodes: ReadonlyMap<string, MapNode>) {
  const { file } = change;
  const ids: string[] = [];
  const warnings: ReturnType<typeof sourceWarning>[] = [];
  const warn = (rule: SourceWarningRule) => warnings.push(sourceWarning(rule, file));
  const handlers: ChangedHandler[] = [];
  const classes = new Map<number | undefined, Map<string, number>>();
  const handlerIds = new Map<string, number>();
  const matchesGraph = (site: MapNode) => graphSiteMatches(graphNodes.get(site.id), site);
  const after = parseView(file, change.after, classes, handlerIds, matchesGraph, matchesGraph);
  const before = parseView(file, change.before, classes, handlerIds, after?.exportedNames ?? new Set(), after?.localMethods ?? new Set());
  if (!before || !after) {
    if (!before) {warn("parse-before");}
    if (!after) {warn("parse-after");}
    return { ids, warnings, handlers };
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
    const { site, genericTitle } = match;
    if (graphSiteMatches(graphNodes.get(site.id), site, genericTitle)) {
      ids.push(site.id);
      if (handler && handlerChanged) {
        handlers.push({ id: site.id, name: frameworkMapLabel(handler.name), file, line: handler.line });
      }
    } else {unmapped = true;}
  }

  if (removed) {warn("code-removed");}
  if (changedTags) {warn("registration-tags-changed");}
  if (ambiguous) {warn("ambiguous-node");}
  if (unmapped) {warn("unmapped-source");}
  return { ids, warnings, handlers };
}

export function inspectSourceChanges(graphNodes: ReadonlyMap<string, MapNode>, changes: readonly SourceChange[]) {
  const ids = new Set<string>();
  const warnings: ReturnType<typeof sourceWarning>[] = [];
  const changedFiles = new Set<string>();
  const unresolvedFiles = new Set<string>();
  const handlers: ChangedHandler[] = [];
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
    if (unread || !isSourceFile(file)) {
      warn(sourceWarning("unsupported-file", file));
      continue;
    }
    try {
      const compared = compareFile(change, graphNodes);
      for (const id of compared.ids) {ids.add(id);}
      warn(...compared.warnings);
      for (const handler of compared.handlers) {handlers.push(handler);}
    } catch {
      warn(sourceWarning("comparison-failed", file));
    }
  }
  handlers.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  warnings.sort((a, b) => (a.message < b.message ? -1 : a.message > b.message ? 1 : 0));
  return {
    diff: {
      ids: [...ids].sort(), warnings: warnings.map(({ message }) => message), unresolvedChangedFiles: unresolvedFiles.size,
      ...(handlers.length ? { handlers } : {}),
    },
    warningEvidence: { emitted: warnings, changedFiles },
  };
}

export function changedNodes(graphNodes: ReadonlyMap<string, MapNode>, changes: readonly SourceChange[]) {
  return inspectSourceChanges(graphNodes, changes).diff;
}
