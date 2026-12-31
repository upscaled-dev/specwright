import { createHash } from "node:crypto";
import * as path from "node:path";
import { normalizePathKey } from "../utils/path-keys";
import { relativeChildPath } from "../utils/working-dir";
import type { ImportHistoryLimit } from "../webview/test-insights-protocol";

export type JsonObject = Record<string, unknown>;
export function object(value: unknown): JsonObject | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as JsonObject : undefined;
}

export function digest(value: string): string {return createHash("sha256").update(value).digest("hex");}

export function shorten(value: string, limit: number): string {
  if (value.length <= limit) {return value;}
  const head = Math.floor((limit - 1) / 2);
  return `${value.slice(0, head)}…${value.slice(-(limit - head - 1))}`;
}

export function label(value: string, limit: number): string {
  const trimmed = value.trim();
  const leading = value.length - value.trimStart().length;
  const trailing = value.length - value.trimEnd().length;
  const whitespace = (count: number, position: string, sample: string): string => {
    const kind = /[^ ]/u.test(sample) ? "whitespace character" : "space";
    return `${count} ${position}${kind}${count === 1 ? "" : "s"}`;
  };
  const edges = trimmed
    ? [leading && whitespace(leading, "leading ", value.slice(0, leading)),
      trailing && whitespace(trailing, "trailing ", value.slice(-trailing))].filter(Boolean).join(", ")
    : value && whitespace(value.length, "", value);
  const note = edges ? ` (${edges})` : "";
  return `${shorten(trimmed, limit - note.length)}${note}`.trimStart();
}

export function portableReportPaths(config: JsonObject) {
  const reportedRoot = config["rootDir"];
  const windows = typeof reportedRoot === "string" && /^(?:[a-z]:[/\\]|[/\\]{2}[^/\\]+[/\\][^/\\]+)/iu.test(reportedRoot);
  const paths = windows ? path.win32 : path.posix;
  const read = (value: unknown): string | undefined => {
    if (typeof value !== "string" || !value.trim() || value.includes("\0") || /^[a-z][a-z\d+.-]*:\/\//iu.test(value)) {return undefined;}
    if (!windows && (/^[a-z]:/iu.test(value) || value.includes("\\") || value.startsWith("//"))) {return undefined;}
    if (windows && (/^[a-z]:(?![/\\])/iu.test(value) || /^[/\\](?![/\\])/u.test(value))) {return undefined;}
    return paths.normalize(windows ? normalizePathKey(value) : value);
  };
  const root = read(reportedRoot), file = read(config["configFile"]);
  const absoluteRoot = root && paths.isAbsolute(root) ? root : undefined;
  const absoluteConfig = file && paths.isAbsolute(file) && !file.endsWith(paths.sep) ? file : undefined;
  const testRoot = absoluteRoot && absoluteConfig && relativeChildPath(paths.dirname(absoluteConfig), absoluteRoot, paths);
  const configPath = absoluteRoot && absoluteConfig && (relativeChildPath(absoluteRoot, absoluteConfig, paths)
    ?? (testRoot && paths.relative(absoluteRoot, absoluteConfig)));
  const sourcePath = (value: unknown): string | undefined => {
    const source = read(value);
    if (!source || source.endsWith(paths.sep)) {return undefined;}
    const relative = paths.isAbsolute(source)
      ? absoluteRoot && source.length > absoluteRoot.length && relativeChildPath(absoluteRoot, source, paths)
      : source;
    if (!relative || relative === "." || relative === ".." || relative.startsWith(`..${paths.sep}`)) {return undefined;}
    return windows ? normalizePathKey(relative) : relative;
  };
  return {
    config: configPath ? { path: windows ? normalizePathKey(configPath) : configPath,
      testRoot: testRoot && (windows ? normalizePathKey(testRoot) : testRoot) } : undefined,
    source: sourcePath,
    fileSuiteTitle(suite: JsonObject): unknown {
      const title = suite["title"];
      if (!windows || typeof title !== "string" || suite["line"] !== 0 || suite["column"] !== 0) {return title;}
      // Playwright gives the file suite a native title and writes the same location with slashes.
      const file = sourcePath(suite["file"]);
      return file?.replaceAll("/", "\\") === title ? file : title;
    },
  };
}

interface Project {
  readonly name: string;
  readonly project: string;
  readonly environment: string;
  readonly key: string;
  readonly repeatEach: unknown;
  readonly named: boolean;
  readonly environmentKnown: boolean;
}

export function reportProjects(config: JsonObject) {
  const names = new Map<string, number>();
  const ids = new Map<string, Project | null>();
  for (const value of Array.isArray(config["projects"]) ? config["projects"] : []) {
    const project = object(value);
    const name = project?.["name"], id = project?.["id"];
    if (typeof name !== "string" || typeof id !== "string") {continue;}
    const environment = object(project?.["metadata"])?.["environment"];
    names.set(name, (names.get(name) ?? 0) + 1);
    ids.set(id, ids.has(id) ? null : {name, project: label(name, 160),
      environment: typeof environment === "string" ? label(environment, 160) : "",
      key: digest(JSON.stringify([name, typeof environment === "string" ? environment : null])), repeatEach: project?.["repeatEach"],
      named: !!name.trim(),
      environmentKnown: environment === undefined || typeof environment === "string"});
  }
  return (test: JsonObject): { project: string; environment: string; key?: string; historyLimit?: ImportHistoryLimit } => {
    const id = test["projectId"], name = test["projectName"];
    const entry = typeof id === "string" && ids.get(id);
    if (!entry || entry.name !== name) {
      return {project: typeof name === "string" ? label(name, 160) : "", environment: "",
        historyLimit: entry === null ? "duplicateProject" : "project"};
    }
    const { project, environment, repeatEach, key } = entry;
    if (!entry.named || names.get(entry.name) !== 1) {return {project, environment, historyLimit: "duplicateProject"};}
    if (!entry.environmentKnown || (repeatEach !== undefined && (!Number.isSafeInteger(repeatEach) || (repeatEach as number) < 1))) {
      return {project, environment, historyLimit: "project"};
    }
    if (typeof repeatEach === "number" && repeatEach > 1) {return {project, environment, historyLimit: "repeats"};}
    return {project, environment, key};
  };
}
