import { boundedText, exact, record } from "./protocol-validation";

export const MAP_TYPES = ["Scenario", "Example", "Step", "Step definition", "Hook", "Handler", "Fixture", "Method", "API request"] as const;
export const CALL_GAP_FIELDS = ["unclassifiedCalls", "skippedBodies", "uninspectedBodies"] as const;
export interface MapNode {
  id: string;
  type: typeof MAP_TYPES[number];
  title: string;
  file: string;
  line: number;
  caseIdentity?: { id: string; outlineLine?: number; example?: string };
  callGaps?: Record<typeof CALL_GAP_FIELDS[number], number>;
}
export interface MapGraph {
  schemaVersion: 1 | 2;
  scope: "full";
  nodes: MapNode[];
  edges: { from: string; to: string }[];
}

export type MapAction =
  | { type: "ready" | "refresh" | "check" | "saved" | "live" | "usage" | "flow" | "source" }
  | { type: "select"; id: string }
  | { type: "search"; query: string; page: number; filter: "scenarios" | "nodes" | "usage" | "steps" | "setup" | "related" | "evidence" }
  | { type: "root"; index: number }
  | { type: "save"; replace: boolean }
  | { type: "cache"; enabled: boolean }
  | { type: "export"; format: "svg" | "view" | "full" | "evidence" };

export function mapAction(input: unknown): input is MapAction {
  if (!record(input)) {return false;}
  const index = (value: unknown) => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
  switch (input["type"]) {
    case "ready": case "refresh": case "check": case "saved": case "live": case "usage": case "flow": case "source":
      return exact(input, ["type"]);
    case "select": return exact(input, ["type", "id"]) && boundedText(input["id"], 4096);
    case "search": return exact(input, ["type", "query", "page", "filter"]) && index(input["page"])
      && boundedText(input["query"], 256)
      && (input["filter"] === "scenarios" || input["filter"] === "nodes" || input["filter"] === "usage"
        || input["filter"] === "steps" || input["filter"] === "setup" || input["filter"] === "related" || input["filter"] === "evidence");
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
  | { type: "busy"; busy: boolean }
  | { type: "notice"; text: string }
  | { type: "results"; query: string; filter: Extract<MapAction, { type: "search" }>["filter"];
      rows: (MapNode & { reason?: string })[]; summary: string; page: number; pages: number; total: number }
  | { type: "view"; roots: string[]; index: number; notice: string; snapshot: SnapshotStatus; cached: boolean;
      saved: boolean; total: number; nodes: number; edges: number; stale: boolean;
      diagram?: { svg: string; heading: string; summary: string; selected: MapNode; usage: boolean;
        steps: { step: MapNode; count: number; target?: MapNode }[]; stepCount: number;
        setup: MapNode[]; setupCount: number; scenario: MapNode; snippet: string; sourceUnavailable?: string; related: MapNode[]; relatedCount: number } };
