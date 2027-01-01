import { DEFAULT_FEATURE_PATTERN, MAX_ONE_SHOT_GLOBS, MAX_ONE_SHOT_GLOB_LENGTH } from "./glob-limits";
import { boundedText, exact, exactOrOptional, nonEmptyText, record } from "./protocol-validation";

export const MAP_TYPES = ["Scenario", "Example", "Step", "Step definition", "Hook", "Handler", "Fixture", "Method", "API request"] as const;
export const CALL_GAP_FIELDS = ["unclassifiedCalls", "skippedBodies", "uninspectedBodies"] as const;
export const DIAGRAM_FILTERS = [
  { type: "Step", id: "hide-steps", label: "Steps" },
  { type: "Step definition", id: "hide-step-definitions", label: "Step definitions" },
  { type: "Hook", id: "hide-hooks", label: "Hooks" },
  { type: "Fixture", id: "hide-fixtures", label: "Fixtures" },
] as const;
type HiddenNode = typeof DIAGRAM_FILTERS[number]["type"];
export interface MapNode {
  id: string;
  type: typeof MAP_TYPES[number] | "Playwright test" | "Class";
  title: string;
  file: string;
  line: number;
  span?: { start: number; end: number; column: number };
  caseIdentity?: { id: string; outlineLine?: number; example?: string };
  callGaps?: Record<typeof CALL_GAP_FIELDS[number], number>;
}

export const mapNodeLocation = (node: MapNode): string =>
  `${node.file}:${node.line}${node.span ? `:${node.span.column + 1}` : ""}`;
export interface MapGraph {
  schemaVersion: 1 | 2;
  scope: "full";
  nodes: MapNode[];
  edges: { from: string; to: string }[];
}

export interface LivePlaywrightGraph {
  scope: "playwright";
  nodes: MapNode[];
  edges: MapGraph["edges"];
  requestCallers: Map<string, Set<string>>;
}

export interface MapPaths {
  features: readonly string[];
  steps: readonly string[];
  folders: readonly string[];
}

export type ScanPaths = MapPaths | { playwright: string };

export function validPlaywrightPath(pattern: string): boolean {
  return nonEmptyText(pattern, MAX_ONE_SHOT_GLOB_LENGTH) && pattern === pattern.trim()
    && !/[\\:!\x00-\x1f\x7f]/.test(pattern)
    && !/(^|[/,{])\.\.($|[/,}])/.test(pattern)
    && (pattern === "." || pattern.split("/").every(part => part && part !== "." && part !== ".."));
}

function pathList(value: unknown): value is string[] {
  return Array.isArray(value) && value.length <= MAX_ONE_SHOT_GLOBS && new Set(value).size === value.length
    && [...value].every(text => nonEmptyText(text, MAX_ONE_SHOT_GLOB_LENGTH));
}

// Folder names are literal prefixes of the default feature glob. Never let a prefix introduce a new glob.
export function validFeatureFolder(folder: string): boolean {
  return folder.length + 1 + DEFAULT_FEATURE_PATTERN.length <= MAX_ONE_SHOT_GLOB_LENGTH
    && !/[\\:*?[\]{}!\x00-\x1f]/.test(folder) && folder.split("/").every(part => part && part !== "." && part !== "..");
}

export type MapAction =
  | { type: "paths" }
  | { type: "scan-paths"; index: number; paths: ScanPaths }
  | { type: "ready" | "refresh" | "scan" | "cancel" | "discover" | "load-tests" | "show-logs" | "check" | "saved" | "live" | "usage" | "flow" | "source" }
  | { type: "select"; id: string; stepId?: string }
  | { type: "focus"; id: string }
  | { type: "diagram-filters"; hidden: readonly HiddenNode[] }
  | { type: "search"; query: string; page: number; filter: "candidates" | "scenarios" | "nodes" | "usage" | "steps" | "setup" | "related" | "evidence" }
  | { type: "root"; index: number }
  | { type: "save"; replace: boolean }
  | { type: "cache"; enabled: boolean }
  | { type: "export"; format: "svg" | "view" | "full" | "evidence" };

export function mapAction(input: unknown): input is MapAction {
  if (!record(input)) {return false;}
  const index = (value: unknown) => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
  switch (input["type"]) {
    case "ready": case "refresh": case "scan": case "cancel": case "discover": case "load-tests": case "show-logs":
    case "check": case "saved": case "live": case "usage": case "flow": case "source":
      return exact(input, ["type"]);
    case "select": return exactOrOptional(input, ["type", "id"], ["stepId"]) && boundedText(input["id"], 4096)
      && (!Object.hasOwn(input, "stepId") || nonEmptyText(input["stepId"], 4096));
    case "focus": return exact(input, ["type", "id"]) && boundedText(input["id"], 4096);
    case "diagram-filters": {
      const hidden = input["hidden"];
      return exact(input, ["type", "hidden"]) && Array.isArray(hidden) && hidden.length <= DIAGRAM_FILTERS.length
        && new Set(hidden).size === hidden.length
        && [...hidden].every((kind) => DIAGRAM_FILTERS.some(({ type }) => type === kind));
    }
    case "search": return exact(input, ["type", "query", "page", "filter"]) && index(input["page"])
      && boundedText(input["query"], 256)
      && (input["filter"] === "candidates" || input["filter"] === "scenarios" || input["filter"] === "nodes" || input["filter"] === "usage"
        || input["filter"] === "steps" || input["filter"] === "setup" || input["filter"] === "related" || input["filter"] === "evidence");
    case "paths": return exact(input, ["type"]);
    case "scan-paths": {
      const paths = input["paths"];
      return exact(input, ["type", "index", "paths"]) && index(input["index"]) && record(paths)
        && (exact(paths, ["playwright"]) && typeof paths["playwright"] === "string" && validPlaywrightPath(paths["playwright"])
        || exact(paths, ["features", "steps", "folders"])
        && pathList(paths["features"]) && paths["features"].length > 0 && pathList(paths["steps"])
        && pathList(paths["folders"]) && paths["folders"].every(validFeatureFolder));
    }
    case "root": return exact(input, ["type", "index"]) && index(input["index"]);
    case "save": return exact(input, ["type", "replace"]) && typeof input["replace"] === "boolean";
    case "cache": return exact(input, ["type", "enabled"]) && typeof input["enabled"] === "boolean";
    case "export": return exact(input, ["type", "format"])
      && (input["format"] === "svg" || input["format"] === "view" || input["format"] === "full" || input["format"] === "evidence");
    default: return false;
  }
}

export type SnapshotStatus = "absent" | "current" | "different" | "protected" | "unavailable";
export type MapMessage =
  | { type: "paths"; index: number; available?: MapPaths; selected?: ScanPaths }
  | { type: "busy"; busy: boolean; scan?: "folder" | "focus" | "paths" }
  | { type: "notice"; text: string }
  | { type: "test-discovery"; state: "loading" | "ready" | "failed" }
  | { type: "results"; query: string; filter: Extract<MapAction, { type: "search" }>["filter"];
      rows: (MapNode & { reason?: string })[]; summary: string; page: number; pages: number; total: number; canLoad?: boolean }
  | { type: "view"; roots: string[]; index: number; notice: string; snapshot: SnapshotStatus; cached: boolean;
      scope: "empty" | "cache" | "focus" | "paths" | "playwright" | "full"; canFocus: boolean;
      saved: boolean; total: number; nodes: number; edges: number; stale: boolean; hidden: readonly HiddenNode[];
      canStore: boolean; compactStorage?: { bytes: number; storedBytes: number };
      skippedFiles?: { total: number; rows: { file: string; reason: string }[] };
      diagram?: { svg: string; heading: string; summary: string; selected: MapNode; usage: boolean;
        traceStepId?: string; tracedRows?: string[];
        steps: { step: MapNode; count: number; target?: MapNode }[]; stepCount: number;
        setup: MapNode[]; setupCount: number; scenario: MapNode; snippet: string; sourceUnavailable?: string; related: MapNode[]; relatedCount: number } };
